# -*- coding: utf-8 -*-
"""用模拟服务端验证 stt_server.py 的 http 引擎路径（不需要真模型）。"""
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = 18080
HERE = os.path.dirname(os.path.abspath(__file__))


class Mock(BaseHTTPRequestHandler):
    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        ctype = self.headers.get("Content-Type", "")
        if self.path.endswith("/chat/completions"):
            j = json.loads(body)
            blob = json.dumps(j)
            has_audio = "input_audio" in blob
            b64_ok = '"format": "wav"' in blob or '"format":"wav"' in blob
            payload = {"choices": [{"message": {
                "content": f"MOCK-CHAT audio={has_audio} fmt={b64_ok}"}}]}
        else:
            is_multi = "multipart/form-data" in ctype
            has_file = b'name="file"' in body
            has_riff = b"RIFF" in body          # 真的把 wav 字节传上来了
            payload = {"text": f"MOCK-TR audio={is_multi} file={has_file} wav={has_riff}"}
        out = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


def main():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    import ctypes
    try:
        ctypes.WinDLL("kernel32").SetConsoleOutputCP(65001)
    except Exception:
        pass

    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Mock)
    threading.Thread(target=srv.serve_forever, daemon=True).start()

    cfg = {
        "active": "mock-chat",
        "engines": {
            "mock-chat": {
                "type": "http",
                "url": f"http://127.0.0.1:{PORT}/v1/chat/completions",
                "api": "openai-chat",
                "model": "qwen3-asr",
                "prompt": "转写",
                "extract": "choices.0.message.content",
                "note": "模拟 llama-server",
            },
            "mock-tr": {
                "type": "http",
                "url": f"http://127.0.0.1:{PORT}/v1/audio/transcriptions",
                "api": "openai-transcriptions",
                "model": "whisper-1",
                "extract": "text",
                "note": "模拟 OpenAI 兼容转写服务",
            },
            "mock-dead": {
                "type": "http",
                "url": "http://127.0.0.1:19999/v1/audio/transcriptions",
                "api": "openai-transcriptions",
                "model": "x",
                "extract": "text",
                "note": "故意指向一个没人监听的端口",
            },
        },
    }
    cfg_path = os.path.join(HERE, "test-engines.json")
    with open(cfg_path, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)

    py = sys.executable
    script = os.path.join(HERE, "stt_server.py")
    sample = os.path.join(HERE, "sample.wav")

    def run(engine):
        p = subprocess.run([py, script, "--file", sample,
                            "--config", cfg_path, "--engine", engine],
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace")
        return p.returncode, (p.stdout or "").strip(), (p.stderr or "").strip()

    print("=== 引擎就绪状态 ===")
    subprocess.run([py, script, "--list-engines", "--config", cfg_path],
                   encoding="utf-8", errors="replace")

    for eng, want in [("mock-chat", "audio=True"), ("mock-tr", "wav=True")]:
        rc, out, err = run(eng)
        ok = want in out
        print(f"\n=== {eng} ===  {'✅ 通过' if ok else '❌ 失败'}")
        print(f"  returncode = {rc}")
        print(f"  stdout     = {out}")
        if err:
            print(f"  stderr     = {err[:200]}")

    print("\n=== mock-dead（后端没起，应给出清晰错误）===")
    rc, out, err = run("mock-dead")
    print(f"  returncode = {rc}")
    print(f"  stderr     = {err[:300]}")

    srv.shutdown()
    os.unlink(cfg_path)


if __name__ == "__main__":
    main()
