#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
本地 STT —— 模型切换界面

打开就能看到所有引擎，点一下切换。服务在跑就立刻生效（热切换），
没跑就写进 engines.json，下次启动时加载。

零第三方依赖：只用 Python 标准库（tkinter + urllib）。
"""

from __future__ import annotations

import ctypes
import json
import os
import socket
import subprocess
import sys
import threading
import tkinter as tk
import urllib.error
import urllib.request
from tkinter import messagebox, ttk

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import stt_server as stt  # noqa: E402  复用引擎解析逻辑，单一数据源

CONFIG = os.path.join(HERE, "engines.json")
SERVER_PY = os.path.join(HERE, "stt_server.py")
DEFAULT_PORT = 8765

# 界面配色
BG = "#1e1f22"
BG2 = "#2b2d31"
FG = "#e6e6e6"
FG_DIM = "#9a9a9a"
ACCENT = "#4c8bf5"
OK = "#3fb950"
WARN = "#d29922"
BAD = "#f85149"


def server_alive(port: int = DEFAULT_PORT, timeout: float = 0.4) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def http_json(url: str, payload: dict | None = None, timeout: float = 8.0):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(url, data=data, method="POST" if data else "GET")
    if data:
        req.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def read_active() -> str:
    try:
        with open(CONFIG, "r", encoding="utf-8") as f:
            return json.load(f).get("active", "")
    except Exception:
        return ""


def write_active(name: str) -> None:
    with open(CONFIG, "r", encoding="utf-8") as f:
        cfg = json.load(f)
    cfg["active"] = name
    with open(CONFIG, "w", encoding="utf-8") as f:
        json.dump(cfg, f, ensure_ascii=False, indent=2)


class App(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("本地 STT —— 模型切换")
        self.geometry("940x560")
        self.minsize(760, 440)
        self.configure(bg=BG)

        self.registry = None
        self.rows: list[dict] = []
        self.busy = False

        self._build()
        self.after(100, self.refresh)
        self.after(4000, self._tick)

    # ---------------- 界面 ----------------
    def _build(self):
        style = ttk.Style(self)
        try:
            style.theme_use("clam")
        except tk.TclError:
            pass
        style.configure("Treeview", background=BG2, fieldbackground=BG2,
                        foreground=FG, rowheight=30, borderwidth=0)
        style.configure("Treeview.Heading", background=BG, foreground=FG_DIM,
                        relief="flat", padding=6)
        style.map("Treeview", background=[("selected", ACCENT)],
                  foreground=[("selected", "#ffffff")])

        # 顶部状态条
        top = tk.Frame(self, bg=BG)
        top.pack(fill="x", padx=16, pady=(14, 6))

        tk.Label(top, text="本地 STT", bg=BG, fg=FG,
                 font=("Microsoft YaHei UI", 15, "bold")).pack(side="left")

        self.lbl_state = tk.Label(top, text="检测中…", bg=BG, fg=FG_DIM,
                                  font=("Microsoft YaHei UI", 10))
        self.lbl_state.pack(side="left", padx=16)

        self.lbl_current = tk.Label(top, text="", bg=BG, fg=ACCENT,
                                    font=("Microsoft YaHei UI", 10, "bold"))
        self.lbl_current.pack(side="right")

        # 列表
        wrap = tk.Frame(self, bg=BG)
        wrap.pack(fill="both", expand=True, padx=16, pady=6)

        cols = ("name", "type", "model", "size", "status")
        self.tree = ttk.Treeview(wrap, columns=cols, show="headings",
                                 selectmode="browse")
        for c, t, w, a in [
            ("name", "引擎", 150, "w"),
            ("type", "类型", 60, "center"),
            ("model", "模型", 300, "w"),
            ("size", "大小", 80, "e"),
            ("status", "状态", 150, "w"),
        ]:
            self.tree.heading(c, text=t)
            self.tree.column(c, width=w, anchor=a, stretch=(c == "model"))
        self.tree.pack(side="left", fill="both", expand=True)

        sb = ttk.Scrollbar(wrap, orient="vertical", command=self.tree.yview)
        sb.pack(side="right", fill="y")
        self.tree.configure(yscrollcommand=sb.set)

        self.tree.tag_configure("current", foreground=ACCENT)
        self.tree.tag_configure("ready", foreground=FG)
        self.tree.tag_configure("missing", foreground=FG_DIM)

        self.tree.bind("<<TreeviewSelect>>", lambda e: self._on_select())
        self.tree.bind("<Double-1>", lambda e: self.switch())

        # 备注
        self.lbl_note = tk.Label(self, text="", bg=BG, fg=FG_DIM, anchor="w",
                                 justify="left", wraplength=880,
                                 font=("Microsoft YaHei UI", 9))
        self.lbl_note.pack(fill="x", padx=18, pady=(0, 8))

        # 按钮
        bar = tk.Frame(self, bg=BG)
        bar.pack(fill="x", padx=16, pady=(0, 6))

        self.btn_switch = self._btn(bar, "切换到此模型", self.switch, ACCENT, "#fff")
        self.btn_switch.pack(side="left")
        self._btn(bar, "刷新", self.refresh).pack(side="left", padx=6)

        self.btn_srv = self._btn(bar, "启动服务", self.toggle_server)
        self.btn_srv.pack(side="right")
        self._btn(bar, "浏览器打开", self.open_browser).pack(side="right", padx=6)

        # 底部消息
        self.lbl_msg = tk.Label(self, text="", bg=BG, fg=FG_DIM, anchor="w",
                                font=("Microsoft YaHei UI", 9))
        self.lbl_msg.pack(fill="x", padx=18, pady=(0, 12))

    def _btn(self, parent, text, cmd, bg=BG2, fg=FG):
        return tk.Button(parent, text=text, command=cmd, bg=bg, fg=fg,
                         activebackground=ACCENT, activeforeground="#fff",
                         relief="flat", bd=0, padx=14, pady=7, cursor="hand2",
                         font=("Microsoft YaHei UI", 9))

    def msg(self, text, color=FG_DIM):
        self.lbl_msg.configure(text=text, fg=color)

    # ---------------- 数据 ----------------
    def refresh(self):
        if self.busy:
            return
        self.busy = True
        self.msg("读取中…")
        threading.Thread(target=self._load, daemon=True).start()

    def _load(self):
        try:
            reg = stt.EngineRegistry(CONFIG)
            rows = []
            for name, spec in reg.engines.items():
                miss = spec.missing()
                size = ""
                if spec.type == "cmd" and spec.model and os.path.exists(spec.model):
                    size = f"{os.path.getsize(spec.model) / 1048576:.0f} MB"
                rows.append({
                    "name": name,
                    "type": spec.type,
                    "model": os.path.basename(spec.model) if spec.model else "—",
                    "size": size,
                    "note": spec.note,
                    "ready": (not miss) and (not spec.disabled),
                    "disabled": spec.disabled,
                    "why": "已停用" if spec.disabled else (miss[0] if miss else ""),
                })
            self.after(0, self._render, rows)
        except Exception as e:
            self.after(0, lambda: self._fail(f"{type(e).__name__}: {e}"))

    def _fail(self, text):
        self.busy = False
        self.msg("读取配置失败：" + text, BAD)

    def _render(self, rows):
        self.rows = rows
        active = read_active()
        sel = self.tree.selection()
        keep = self.tree.item(sel[0], "values")[0] if sel else None

        self.tree.delete(*self.tree.get_children())
        for r in rows:
            if r["name"] == active:
                status, tag = "● 使用中", "current"
            elif r["ready"]:
                status, tag = "○ 可用", "ready"
            else:
                status, tag = "○ " + (r["why"][:18] or "不可用"), "missing"
            iid = self.tree.insert("", "end", tags=(tag,), values=(
                r["name"], r["type"], r["model"], r["size"], status))
            if r["name"] == keep:
                self.tree.selection_set(iid)

        alive = server_alive()
        self.lbl_state.configure(
            text=("● 服务运行中   127.0.0.1:8765" if alive else "○ 服务未启动"),
            fg=(OK if alive else FG_DIM))
        self.lbl_current.configure(text=f"当前模型：{active or '未设置'}")
        self.btn_srv.configure(text="停止服务" if alive else "启动服务")
        self.busy = False
        self.msg(f"共 {len(rows)} 个引擎，"
                 f"{sum(1 for r in rows if r['ready'])} 个可用。双击一行也能切换。")

    def _on_select(self):
        sel = self.tree.selection()
        if not sel:
            return
        name = self.tree.item(sel[0], "values")[0]
        r = next((x for x in self.rows if x["name"] == name), None)
        if r:
            extra = "" if r["ready"] else f"   ⚠ {r['why']}"
            self.lbl_note.configure(text=(r["note"] + extra) or "（无说明）")

    # ---------------- 操作 ----------------
    def switch(self, name: str | None = None):
        sel = self.tree.selection()
        if not name:
            if not sel:
                self.msg("先选一个引擎", WARN)
                return
            name = self.tree.item(sel[0], "values")[0]

        r = next((x for x in self.rows if x["name"] == name), None)
        if r and not r["ready"]:
            if not messagebox.askyesno(
                    "该引擎不可用",
                    f"{name} 当前不可用：\n{r['why']}\n\n仍然切换吗？"
                    "（切换后识别会失败）"):
                return

        try:
            write_active(name)          # 持久化：重启服务也生效
        except Exception as e:
            self.msg(f"写入 engines.json 失败：{e}", BAD)
            return

        if not server_alive():
            self.msg(f"已把默认引擎设为 {name}。服务未运行，启动后生效。", OK)
            self.refresh()
            return

        try:
            res = http_json("http://127.0.0.1:8765/engine", {"name": name})
            self.msg(f"✅ 已切换到 {res.get('active', name)}（已生效，无需重启）", OK)
        except urllib.error.HTTPError as e:
            try:
                detail = json.loads(e.read().decode("utf-8")).get("error", "")
            except Exception:
                detail = f"HTTP {e.code}"
            self.msg(f"服务拒绝切换：{detail}", BAD)
        except Exception as e:
            self.msg(f"切换失败：{e}（已写入配置，重启服务后生效）", WARN)
        self.refresh()

    def toggle_server(self):
        if server_alive():
            self._kill_server()
        else:
            self._start_server()

    def _start_server(self):
        try:
            flags = 0x00000008 | 0x08000000      # DETACHED_PROCESS | NO_WINDOW
            subprocess.Popen([sys.executable, SERVER_PY], cwd=HERE,
                             creationflags=flags,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.msg("正在启动服务…", FG_DIM)
            self.after(2500, self.refresh)
        except Exception as e:
            self.msg(f"启动失败：{e}", BAD)

    def _kill_server(self):
        killed = False
        try:
            out = subprocess.run(
                ["wmic", "process", "where", "name='python.exe'", "get",
                 "ProcessId,CommandLine"],
                capture_output=True, text=True, timeout=10).stdout
            for line in out.splitlines():
                if "stt_server.py" in line:
                    pid = line.strip().split()[-1]
                    if pid.isdigit():
                        subprocess.run(["taskkill", "/PID", pid, "/F"],
                                       capture_output=True)
                        killed = True
        except Exception:
            pass
        self.msg("已停止服务" if killed else "没找到正在运行的服务进程",
                 OK if killed else WARN)
        self.after(800, self.refresh)

    def open_browser(self):
        import webbrowser
        if server_alive():
            webbrowser.open("http://127.0.0.1:8765/health")
        else:
            self.msg("服务没在跑，先点「启动服务」", WARN)

    def _tick(self):
        """后台定时刷新服务状态，不重扫模型文件。"""
        if not self.busy:
            alive = server_alive()
            self.lbl_state.configure(
                text=("● 服务运行中   127.0.0.1:8765" if alive else "○ 服务未启动"),
                fg=(OK if alive else FG_DIM))
            self.btn_srv.configure(text="停止服务" if alive else "启动服务")
        self.after(4000, self._tick)


def main():
    try:
        ctypes.WinDLL("kernel32").SetProcessDpiAwarenessContext(-4)
    except Exception:
        pass
    app = App()
    app.mainloop()


if __name__ == "__main__":
    main()
