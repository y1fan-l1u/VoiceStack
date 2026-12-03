// 下载 SenseVoice q8 + FSMN-VAD，HF 不通则走 ModelScope
import fs from "node:fs";
import path from "node:path";

const OUT = process.argv[2] || "./models";
fs.mkdirSync(OUT, { recursive: true });

const FILES = [
  { name: "sensevoice-small-q8.gguf", repo: "FunAudioLLM/SenseVoiceSmall-GGUF" },
  { name: "fsmn-vad.gguf", repo: "FunAudioLLM/fsmn-vad-GGUF" },
];

const mirrors = (repo, file) => [
  { tag: "ModelScope", url: `https://modelscope.cn/models/${repo}/resolve/master/${file}` },
  { tag: "HuggingFace", url: `https://huggingface.co/${repo}/resolve/main/${file}` },
];

for (const { name, repo } of FILES) {
  const dest = path.join(OUT, name);
  if (fs.existsSync(dest) && fs.statSync(dest).size > 1024) {
    console.log(`跳过（已存在）: ${name}  ${(fs.statSync(dest).size / 1048576).toFixed(1)} MB`);
    continue;
  }
  let ok = false;
  for (const { tag, url } of mirrors(repo, name)) {
    process.stdout.write(`[${tag}] ${name} ... `);
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 120000);
      const r = await fetch(url, { redirect: "follow", signal: ctrl.signal });
      clearTimeout(timer);
      if (!r.ok) { console.log(`HTTP ${r.status}`); continue; }
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length < 1024 * 100) { console.log(`太小 (${buf.length} B)，可能不是模型`); continue; }
      fs.writeFileSync(dest, buf);
      console.log(`✅ ${(buf.length / 1048576).toFixed(1)} MB`);
      ok = true;
      break;
    } catch (e) {
      console.log(`失败: ${e.message}`);
    }
  }
  if (!ok) console.log(`❌ ${name} 所有镜像都失败`);
}

console.log("\n=== models 目录 ===");
for (const f of fs.readdirSync(OUT)) {
  console.log(`  ${(fs.statSync(path.join(OUT, f)).size / 1048576).toFixed(1).padStart(8)} MB  ${f}`);
}
