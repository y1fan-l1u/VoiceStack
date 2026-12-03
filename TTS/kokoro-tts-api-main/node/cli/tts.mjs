#!/usr/bin/env node
// Minimal CLI:  node cli/tts.mjs "你好，世界" -o hello.wav --voice zf_001 --speed 1.0
//
// Flags: -o/--out, --voice, --speed, --format wav|mp3, --sample-rate, --url, --key,
//        --text-file, --voices, --health, -h/--help

import { readFile, writeFile } from 'node:fs/promises';
import { TTSClient } from '../src/client.mjs';

const USAGE = `Usage: node cli/tts.mjs <text> [options]

  -o, --out <path>        output file (default: tts.<format>)
      --text-file <path>  read the text from a UTF-8 file instead of argv
      --voice <id>        voice, e.g. zf_001 (default: server default)
      --speed <n>         speed 0.5-2.0 (default 1.0)
      --format <fmt>      wav | mp3 (default wav)
      --sample-rate <n>   output sample rate (default 24000)
      --url <baseUrl>     service root (default $TTS_BASE_URL or http://127.0.0.1:8020)
      --key <apiKey>      X-API-Key (default $TTS_API_KEY)
      --voices            list available voices and exit
      --health            print service health and exit
`;

function parseArgs(argv) {
  const opts = { text: null, out: null, voice: null, speed: null, format: null, sampleRate: null };
  let action = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '-h':
      case '--help':
        action = 'help';
        break;
      case '-o':
      case '--out':
        opts.out = next();
        break;
      case '--text-file':
        opts.textFile = next();
        break;
      case '--voice':
        opts.voice = next();
        break;
      case '--speed':
        opts.speed = Number(next());
        break;
      case '--format':
        opts.format = next();
        break;
      case '--sample-rate':
        opts.sampleRate = Number(next());
        break;
      case '--url':
        opts.baseUrl = next();
        break;
      case '--key':
        opts.apiKey = next();
        break;
      case '--voices':
        action = 'voices';
        break;
      case '--health':
        action = 'health';
        break;
      default:
        if (arg.startsWith('-')) {
          throw new Error(`unknown argument: ${arg}`);
        }
        if (opts.text === null) opts.text = arg;
        else throw new Error(`unexpected extra argument: ${arg}`);
    }
  }
  return { opts, action };
}

async function main() {
  const { opts, action } = parseArgs(process.argv.slice(2));

  if (action === 'help') {
    console.log(USAGE);
    return 0;
  }

  const client = new TTSClient({
    baseUrl: opts.baseUrl || process.env.TTS_BASE_URL || 'http://127.0.0.1:8020',
    apiKey: opts.apiKey || process.env.TTS_API_KEY || null,
  });

  if (action === 'health') {
    console.log(JSON.stringify(await client.health(), null, 2));
    return 0;
  }

  if (action === 'voices') {
    const data = await client.voices();
    console.log(`${data.count} voices (model ${data.model}, default ${data.default})`);
    for (const v of data.voices) console.log(`  ${v.id.padEnd(8)} ${v.gender.padEnd(6)} ${v.lang}`);
    return 0;
  }

  if (opts.textFile) opts.text = await readFile(opts.textFile, 'utf8');
  if (!opts.text || !opts.text.trim()) {
    console.error(USAGE);
    return 2;
  }

  const format = opts.format || 'wav';
  const out = opts.out || `tts.${format}`;
  const result = await client.synthesize(opts.text, {
    voice: opts.voice,
    speed: opts.speed,
    format: opts.format,
    sampleRate: opts.sampleRate,
  });
  await writeFile(out, result.audio);
  console.log(
    `wrote ${out} (${result.audio.length} bytes, ${result.duration.toFixed(2)}s audio, ` +
      `synth ${result.synthSeconds.toFixed(2)}s, voice ${result.voice}, ${result.format})`,
  );
  return 0;
}

main().then(
  (code) => process.exit(code ?? 0),
  (error) => {
    console.error(`error: ${error.message}`);
    process.exit(1);
  },
);
