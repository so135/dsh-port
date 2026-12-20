#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dsh-port —— DeepSeek Harness 会话与产物迁移工具（导出 / 导入）。

把一台机器上的 DSH 历史对话、对话里引用过的附件（图片/文件）、
对话中生成到工作区的文件，打包成一个可移植的 ZIP；
在另一台（装了插件的）DeepSeek Harness 上导入后，这些对话会重新出现在
侧栏历史里，并且可以继续对话、继续读写工作区。

设计依据是 DSH 0.3.x 的真实磁盘格式（读源码确认，不是猜测）：

  ~/.dsh/sessions/--<projectKey(cwd)>--/<sessionId>/session.v<N>.jsonl.zstd
  ~/.dsh/attachments/v1/objects/<2hex>/<sha256>              # 图片
  ~/.dsh/attachments/v1/files/<2hex>/<sha256>/<name>         # 文件（读取别名）
  ~/.dsh/attachments/v1/file-objects/<2hex>/<sha256>         # 文件（规范对象）
  ~/.dsh/storages/session_projcache/sessions/<sessionId>.json# 派生缓存（可丢）
  ~/.dsh/storages/workspace.json                             # 工作区成员关系

会话日志是「多帧拼接」的 zstd 容器：每帧一段 JSONL，首行是
{"type":"session",...} 头，其后每行一个事件。导出时原样搬运字节；
导入时按需改写头里的 cwd 后重新压成一个带 checksum 的帧 —— DSH 的
追加逻辑只要求帧结构合法，所以单帧文件完全兼容。

用法：
  python dsh-port.py export -o dsh-bundle.zip
  python dsh-port.py list   dsh-bundle.zip
  python dsh-port.py verify dsh-bundle.zip
  python dsh-port.py import dsh-bundle.zip --cwd "D:/work/new-workspace"
  python dsh-port.py import dsh-bundle.zip --keep-cwd          # 保留原 cwd
  python dsh-port.py import dsh-bundle.zip --cwd ... --attach-workspace

依赖：Python 3.9+，以及 zstandard（或 pyzstd / zstd 命令行，任一即可）。
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import json
import os
import platform
import re
import shutil
import sys
import tempfile
import uuid
import zipfile
from pathlib import Path

TOOL = "dsh-port"
BUNDLE_FORMAT = "dsh-port"
BUNDLE_VERSION = 2
TOOL_VERSION = "2.0.0"
MANIFEST = "dsh-port.json"
ZSTD_MAGIC = 0xFD2FB528
LOG_RE = re.compile(r"^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$")
DIGEST_RE = re.compile(r"sha256:([0-9a-f]{64})")
FILE_KEYS = ("file_path", "path", "paths", "files", "file", "target_path", "destination")

# v2：工作区源码树与记忆节
SKIP_DIRS = {
    "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv",
    ".mypy_cache", ".pytest_cache", ".next", ".turbo", ".cache",
}
SOURCE_EXT = {
    ".py", ".pyi", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".svelte",
    ".ps1", ".psm1", ".sh", ".bash", ".zsh", ".cmd", ".bat", ".fish",
    ".md", ".mdx", ".txt", ".rst", ".json", ".json5", ".jsonl", ".yml", ".yaml",
    ".toml", ".ini", ".cfg", ".conf", ".html", ".htm", ".css", ".scss", ".less",
    ".svg", ".xml", ".xsd", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".go", ".rs",
    ".java", ".kt", ".swift", ".rb", ".php", ".lua", ".pl", ".r", ".m", ".mm",
    ".sql", ".graphql", ".proto", ".gradle", ".cmake", ".make", ".mk", ".au3",
    ".asm", ".s", ".vbs", ".reg", ".service", ".desktop", ".patch", ".diff", ".lock",
}


class PortError(Exception):
    """面向用户的失败：打印信息后以非零码退出。"""


def eprint(*args: object) -> None:
    print(*args, file=sys.stderr)


def now_iso() -> str:
    return _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def human_bytes(n: int) -> str:
    value = float(n)
    for unit in ("B", "KiB", "MiB", "GiB", "TiB"):
        if value < 1024 or unit == "TiB":
            return f"{int(value)}B" if unit == "B" else f"{value:.1f}{unit}"
        value /= 1024
    return f"{n}B"


def resolve_home(explicit: str | None) -> Path:
    if explicit:
        return Path(explicit).expanduser().resolve()
    env = os.environ.get("DSH_HOME", "").strip()
    if env:
        return Path(env).expanduser().resolve()
    return (Path.home() / ".dsh").resolve()


# --------------------------------------------------------------------------- #
# 路径编码：严格复刻 DSH 的 projectKey / encodeSegment
# --------------------------------------------------------------------------- #

def utf16_units(text: str) -> list[int]:
    raw = text.encode("utf-16-le", "surrogatepass")
    return [raw[i] | (raw[i + 1] << 8) for i in range(0, len(raw), 2)]


_SEGMENT_SAFE = set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")


def encode_segment(raw: str) -> str:
    if raw == "":
        raise PortError("会话 id 为空，无法定位目录")
    if raw == ".":
        return "~002E"
    if raw == "..":
        return "~002E~002E"
    out: list[str] = []
    for code in utf16_units(raw):
        ch = chr(code)
        if (code < 0xD800 or code > 0xDFFF) and ch in _SEGMENT_SAFE and ch != "~":
            out.append(ch)
        else:
            out.append("~%04X" % code)
    return "".join(out)


def project_key(cwd: str) -> str:
    if cwd == "":
        raise PortError("空的项目路径无法生成会话分组目录")
    out: list[str] = []
    separator_run = False
    for code in utf16_units(cwd):
        ch = chr(code)
        if ch in "/\\:":
            if not separator_run:
                out.append("-")
            separator_run = True
        elif (code < 0xD800 or code > 0xDFFF) and ch in _SEGMENT_SAFE and ch != "~":
            out.append(ch)
            separator_run = False
        else:
            out.append("~%04X" % code)
            separator_run = False
    slug = "".join(out).lstrip("-") or "root"
    return "--%s--" % slug[:251]


def project_dir(home: Path, cwd: str | None) -> Path:
    return home / "sessions" / ("_no-cwd" if cwd is None else project_key(cwd))


def session_dir(home: Path, cwd: str | None, session_id: str) -> Path:
    return project_dir(home, cwd) / encode_segment(session_id)


def log_basename(version: int) -> str:
    return "session.jsonl" if version == 0 else f"session.v{version}.jsonl"


# --------------------------------------------------------------------------- #
# zstd 多帧容器
# --------------------------------------------------------------------------- #

def _backend() -> tuple[str, object]:
    try:
        import zstandard  # type: ignore
        return "zstandard", zstandard
    except ImportError:
        pass
    try:
        import pyzstd  # type: ignore
        return "pyzstd", pyzstd
    except ImportError:
        pass
    if shutil.which("zstd"):
        return "cli", None
    raise PortError(
        "缺少 zstd 支持，任选一种安装：\n"
        "  python -m pip install zstandard\n"
        "  python -m pip install pyzstd\n"
        "  winget install Facebook.Zstandard   (提供 zstd.exe)"
    )


def scan_frames(buf: bytes) -> tuple[list[tuple[int, int]], int | None]:
    """返回完整帧区间与被截断尾帧的起点（等价 DSH 的 scanZstdFrames）。"""
    frames: list[tuple[int, int]] = []
    off, n = 0, len(buf)
    while off < n:
        start = off
        if n - off < 4:
            return frames, start
        if int.from_bytes(buf[off:off + 4], "little") != ZSTD_MAGIC:
            raise PortError(f"会话日志损坏：偏移 {off} 处不是 zstd 帧头")
        off += 4
        if off == n:
            return frames, start
        desc = buf[off]
        off += 1
        if desc & 0x18:
            raise PortError(f"会话日志损坏：偏移 {off - 1} 的帧头带有保留位")
        cs_flag = desc >> 6
        single = desc & 0x20
        checksum = desc & 0x04
        dict_flag = desc & 0x03
        dict_bytes = 4 if dict_flag == 3 else dict_flag
        cs_bytes = (1 if single else 0) if cs_flag == 0 else 1 << cs_flag
        rest = (0 if single else 1) + dict_bytes + cs_bytes
        if n - off < rest:
            return frames, start
        off += rest
        while True:
            if n - off < 3:
                return frames, start
            header = int.from_bytes(buf[off:off + 3], "little")
            off += 3
            last = header & 1
            btype = (header >> 1) & 0x03
            size = header >> 3
            if btype == 3:
                raise PortError("会话日志损坏：出现保留块类型")
            payload = 1 if btype == 1 else size
            if n - off < payload:
                return frames, start
            off += payload
            if last:
                break
        if checksum:
            if n - off < 4:
                return frames, start
            off += 4
        frames.append((start, off))
    return frames, None


def _decode_frame(kind: str, mod: object, frame: bytes) -> bytes:
    if kind == "zstandard":
        # DSH 的帧头不带 content-size，decompress() 会拒绝；stream_reader 才行。
        import io
        reader = mod.ZstdDecompressor().stream_reader(io.BytesIO(frame))  # type: ignore[attr-defined]
        try:
            return reader.read()
        finally:
            reader.close()
    if kind == "pyzstd":
        return mod.decompress(frame)  # type: ignore[attr-defined]
    import subprocess
    proc = subprocess.run(["zstd", "-d", "-q", "-c"], input=frame,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise PortError("zstd 解压失败：" + proc.stderr.decode("utf-8", "replace").strip())
    return proc.stdout


def _decode_partial(kind: str, mod: object, tail: bytes) -> bytes:
    try:
        if kind == "zstandard":
            obj = mod.ZstdDecompressor().decompressobj()  # type: ignore[attr-defined]
            return obj.decompress(tail)
        if kind == "pyzstd":
            return mod.decompress(tail, ignore_checksum=True)  # type: ignore[attr-defined]
        import subprocess
        proc = subprocess.run(["zstd", "-d", "-q", "-c"], input=tail,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        return proc.stdout
    except Exception:  # noqa: BLE001
        return b""


def decompress_log(data: bytes) -> tuple[bytes, int, bool]:
    """解出日志明文 → (明文, 完整帧数, 是否有被截断的尾帧)。"""
    kind, mod = _backend()
    frames, torn = scan_frames(data)
    parts = [_decode_frame(kind, mod, data[start:end]) for start, end in frames]
    if torn is not None:
        parts.append(_decode_partial(kind, mod, data[torn:]))
    return b"".join(parts), len(frames), torn is not None


def compress_log(plaintext: bytes) -> bytes:
    """压成一个带 checksum 与 content-size 的合法单帧。"""
    kind, mod = _backend()
    if kind == "zstandard":
        return mod.ZstdCompressor(  # type: ignore[attr-defined]
            level=3, write_checksum=True, write_content_size=True).compress(plaintext)
    if kind == "pyzstd":
        opts = {mod.CParameter.checksumFlag: 1,  # type: ignore[attr-defined]
                mod.CParameter.contentSizeFlag: 1}
        return mod.compress(plaintext, level_or_option=opts)  # type: ignore[attr-defined]
    import subprocess
    proc = subprocess.run(["zstd", "-q", "-3", "--check", "-c"], input=plaintext,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode != 0:
        raise PortError("zstd 压缩失败：" + proc.stderr.decode("utf-8", "replace").strip())
    return proc.stdout


# --------------------------------------------------------------------------- #
# 会话日志
# --------------------------------------------------------------------------- #

class SessionLog:
    """一份会话日志的解析结果（导出用；导入时用 from_bytes）。"""

    def __init__(self, path: Path | None = None, data: bytes | None = None, label: str = "") -> None:
        if data is None:
            if path is None:
                raise PortError("SessionLog 需要 path 或 data")
            data = path.read_bytes()
        self.path = path
        self.label = label or (str(path) if path else "<bundle>")
        self.raw_bytes = data
        self.sha256 = hashlib.sha256(data).hexdigest()
        text, self.frames, self.torn = decompress_log(data)
        self.plain = text
        lines = [ln for ln in text.split(b"\n") if ln.strip()]
        if not lines:
            raise PortError(f"会话日志为空：{self.label}")
        try:
            self.header = json.loads(lines[0])
        except json.JSONDecodeError as exc:
            raise PortError(f"会话头不是合法 JSON：{self.label}：{exc}") from exc
        if self.header.get("type") != "session":
            raise PortError(f"日志首行不是 session 头：{self.label}")
        self.id = str(self.header.get("id") or "")
        if not self.id:
            raise PortError(f"会话头缺少 id：{self.label}")
        self.version = int(self.header.get("version") or 0)
        self.events: list[dict] = []
        for ln in lines[1:]:
            try:
                self.events.append(json.loads(ln))
            except json.JSONDecodeError:
                continue  # 尾行残缺：原字节仍会导出
        self.cwd = self.header.get("cwd")
        self.created_at = int(self.header.get("createdAt") or 0)
        self.updated_at = max([int(e.get("time") or 0) for e in self.events] + [self.created_at])
        self.origin = self.header.get("origin")
        self.parent = self.header.get("parentSession")
        self.preset = self.header.get("agentPreset")
        self.is_seeded = bool(self.header.get("isSeeded"))
        self.title = self._title()
        self.digests, self.produced = self._scan()

    def _title(self) -> str:
        title = ""
        for event in self.events:
            if event.get("type") == "session/title":
                value = (event.get("data") or {}).get("title")
                if isinstance(value, str) and value.strip():
                    title = value.strip()
        return title or "(未命名会话)"

    def _scan(self) -> tuple[list[str], list[str]]:
        digests: list[str] = []
        seen: set[str] = set()
        for match in DIGEST_RE.finditer(self.plain.decode("utf-8", "replace")):
            digest = match.group(1)
            if digest not in seen:
                seen.add(digest)
                digests.append(digest)

        produced: list[str] = []
        ordered: set[str] = set()
        for event in self.events:
            etype = event.get("type")
            data = event.get("data") or {}
            raw_paths: list[str] = []
            if etype == "tool/call":
                raw_paths = _paths_from_args(data.get("arguments"))
            elif etype == "deliverables/presented":
                for item in data.get("files") or []:
                    if isinstance(item, dict) and isinstance(item.get("path"), str):
                        raw_paths.append(item["path"])
            for raw in raw_paths:
                resolved = self._resolve(raw)
                if resolved is not None and resolved not in ordered:
                    ordered.add(resolved)
                    produced.append(resolved)
        return digests, produced

    def _resolve(self, raw: str) -> str | None:
        candidate = Path(raw)
        if not candidate.is_absolute():
            candidate = Path(self.cwd or os.getcwd()) / raw
        try:
            resolved = candidate.resolve()
        except OSError:
            return None
        return str(resolved) if resolved.is_file() else None


def _paths_from_args(arguments: object) -> list[str]:
    if not isinstance(arguments, str) or not arguments:
        return []
    try:
        args = json.loads(arguments)
    except json.JSONDecodeError:
        return []
    found: list[str] = []

    def walk(node: object) -> None:
        if isinstance(node, dict):
            for key, value in node.items():
                if key in FILE_KEYS:
                    if isinstance(value, str):
                        found.append(value)
                    elif isinstance(value, list):
                        for item in value:
                            if isinstance(item, str):
                                found.append(item)
                            elif isinstance(item, dict) and isinstance(item.get("path"), str):
                                found.append(item["path"])
                    elif isinstance(value, dict) and isinstance(value.get("path"), str):
                        found.append(value["path"])
                elif isinstance(value, (dict, list)):
                    walk(value)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(args)
    return found


def find_session_logs(home: Path) -> list[Path]:
    root = home / "sessions"
    if not root.is_dir():
        return []
    logs: list[Path] = []
    for project in sorted(p for p in root.iterdir() if p.is_dir()):
        for entry in sorted(p for p in project.iterdir() if p.is_dir()):
            generations = [f for f in entry.iterdir() if f.is_file() and LOG_RE.match(f.name)]
            if not generations:
                continue

            def rank(path: Path) -> tuple[int, int]:
                match = LOG_RE.match(path.name)
                version = int(match.group(1)) if match and match.group(1) else 0
                return (version, 1 if path.name.endswith(".zstd") else 0)

            logs.append(max(generations, key=rank))
    return logs


# --------------------------------------------------------------------------- #
# 附件仓库（内容寻址）
# --------------------------------------------------------------------------- #

class AttachmentStore:
    def __init__(self, home: Path) -> None:
        self.root = home / "attachments" / "v1"

    def image_path(self, digest: str) -> Path:
        return self.root / "objects" / digest[:2] / digest

    def file_object_path(self, digest: str) -> Path:
        return self.root / "file-objects" / digest[:2] / digest

    def file_alias_path(self, digest: str, name: str) -> Path:
        return self.root / "files" / digest[:2] / digest / name

    def file_names(self, digest: str) -> list[str]:
        directory = self.root / "files" / digest[:2] / digest
        if not directory.is_dir():
            return []
        return sorted(p.name for p in directory.iterdir() if p.is_file())

    def locate(self, digest: str) -> tuple[str, Path | None, list[str]]:
        image = self.image_path(digest)
        if image.is_file():
            return "image", image, []
        names = self.file_names(digest)
        alias = self.file_alias_path(digest, names[0]) if names else None
        if alias is not None and alias.is_file():
            return "file", alias, names
        canonical = self.file_object_path(digest)
        if canonical.is_file():
            return "file", canonical, names or ["file"]
        return "missing", None, names


# --------------------------------------------------------------------------- #
# 导出
# --------------------------------------------------------------------------- #

def _relative_for_bundle(original: str, cwd: str | None) -> str:
    path = Path(original)
    if cwd:
        try:
            return path.relative_to(Path(cwd)).as_posix()
        except ValueError:
            pass
    drive = re.sub(r"[^A-Za-z0-9]+", "_", path.drive or "root").strip("_") or "root"
    parts = [p for p in path.parts if p not in (path.anchor, path.drive, os.sep)]
    return "/".join(["_external", drive, *parts])


def _profile_files(home: Path) -> list[tuple[str, Path]]:
    out: list[tuple[str, Path]] = []
    root = home / "profiles"
    if not root.is_dir():
        return out
    for profile in sorted(p for p in root.iterdir() if p.is_dir()):
        for name in ("cordis.patch.yml", "cordis.yml"):
            candidate = profile / name
            if candidate.is_file():
                out.append((f"{profile.name}/{name}", candidate))
    return out


def walk_workspace(root: Path, mode: str = "source",
                   max_file_bytes: int = 8 * 1024 * 1024,
                   max_total_bytes: int = 2 * 1024 * 1024 * 1024) -> tuple[list[dict], list[dict], int, bool]:
    """遍历工作区，按模式挑选文件。返回 (条目, 跳过项, 总字节, 是否截断)。"""
    entries: list[dict] = []
    skipped: list[dict] = []
    total = 0
    truncated = False

    def walk(directory: Path) -> None:
        nonlocal total, truncated
        if truncated:
            return
        try:
            items = sorted(directory.iterdir(), key=lambda p: p.name)
        except OSError:
            return
        for item in items:
            if truncated:
                return
            rel = item.relative_to(root).as_posix()
            if item.is_symlink():
                skipped.append({"path": rel, "reason": "symlink"})
                continue
            if item.is_dir():
                if item.name in SKIP_DIRS:
                    skipped.append({"path": rel + "/", "reason": "skip-dir"})
                    continue
                walk(item)
                continue
            if not item.is_file():
                continue
            try:
                size = item.stat().st_size
            except OSError:
                skipped.append({"path": rel, "reason": "stat-failed"})
                continue
            if mode == "source" and item.suffix.lower() not in SOURCE_EXT:
                skipped.append({"path": rel, "reason": "binary"})
                continue
            if size > max_file_bytes:
                skipped.append({"path": rel, "reason": f"too-large ({size}B)"})
                continue
            if total + size > max_total_bytes:
                truncated = True
                skipped.append({"path": rel, "reason": "total-budget"})
                return
            total += size
            entries.append({"path": rel, "abs": item, "bytes": size})

    walk(root)
    return entries, skipped, total, truncated


def memory_specs(home: Path, cwd: Path | None, secrets: bool) -> list[dict]:
    """记忆与配置文件清单：每项声明包内路径、导入目标与冲突策略。"""
    specs: list[dict] = []

    def add(abs_path: Path, bundle_rel: str, target_rel: str, mode: str) -> None:
        specs.append({"abs": abs_path, "bundleRel": bundle_rel, "targetRel": target_rel, "mode": mode})

    for name in ("prompt-inject.md", "prompt-inject.local.md"):
        candidate = home / name
        if candidate.is_file():
            add(candidate, f"memory/{name}", name, "replace")

    for abs_path, bundle_rel, target in (
        (home / "AGENTS.md", "memory/AGENTS.md", "AGENTS.md"),
        (home / "CLAUDE.md", "memory/CLAUDE.md", "CLAUDE.md"),
    ):
        if abs_path.is_file():
            add(abs_path, bundle_rel, target, "replace")
    if cwd is not None:
        for abs_path, bundle_rel, target in (
            (cwd / "AGENTS.md", "memory/workspace-AGENTS.md", "AGENTS.md"),
            (cwd / "CLAUDE.md", "memory/workspace-CLAUDE.md", "CLAUDE.md"),
        ):
            if abs_path.is_file():
                add(abs_path, bundle_rel, target, "replace")

    for tree, prefix, target in (
        (".agent-presets", "memory/agent-presets/", ".agent-presets/"),
        ("redteam", "memory/redteam/", "redteam/"),
        ("skills", "memory/skills/", "skills/"),
    ):
        base = home / tree
        if not base.is_dir():
            continue
        for file in sorted(p for p in base.rglob("*") if p.is_file()):
            rel = file.relative_to(base).as_posix()
            add(file, prefix + rel, target + rel, "replace")

    upload_index = home / "llm-deepseek" / "files-v3.json"
    if upload_index.is_file():
        add(upload_index, "memory/llm-deepseek/files-v3.json", "llm-deepseek/files-v3.json", "replace")

    workspace_store = home / "storages" / "workspace.json"
    if workspace_store.is_file():
        add(workspace_store, "memory/storages/workspace.json", "storages/workspace.json", "merge")

    profiles = home / "profiles"
    if profiles.is_dir():
        for profile in sorted(p for p in profiles.iterdir() if p.is_dir()):
            for name in ("cordis.patch.yml", "cordis.yml"):
                candidate = profile / name
                if candidate.is_file():
                    add(candidate, f"memory/profiles/{profile.name}/{name}",
                        f"profiles/{profile.name}/{name}", "sidecar")

    if secrets:
        credentials = home / ".credentials.yaml"
        if credentials.is_file():
            add(credentials, "memory/.credentials.yaml", ".credentials.yaml", "sidecar")

    return specs


def detect_dsh_version() -> str:
    candidates = [
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs" / "DeepSeek Harness" / "resources" / "app" / "dsh" / "package.json",
        Path("/Applications/DeepSeek Harness.app/Contents/Resources/app/dsh/package.json"),
        Path("/usr/lib/deepseek-harness/resources/app/dsh/package.json"),
    ]
    for candidate in candidates:
        try:
            data = json.loads(candidate.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        version = data.get("version")
        if isinstance(version, str):
            return version
    return "unknown"


def cmd_export(args: argparse.Namespace) -> int:
    home = resolve_home(args.home)
    if not (home / "sessions").is_dir():
        raise PortError(f"{home} 下没有 sessions/，确认这是 DSH home（或用 --home 指定）")

    logs = find_session_logs(home)
    if not logs:
        raise PortError(f"{home}/sessions 下没有任何会话")

    wanted = list(args.session or [])
    store = AttachmentStore(home)
    warnings: list[str] = []
    warned_digests: set[str] = set()

    sessions: list[dict] = []
    blobs: list[tuple[str, Path, bool]] = []      # (包内路径, 源文件, 是否已压缩)
    attachments: list[dict] = []
    seen_digests: dict[str, dict] = {}
    file_entries: list[dict] = []
    used_rel: set[str] = set()
    blob_index: dict[str, str] = {}                # sha256 -> 包内路径（跨节去重）

    def add_blob(bundle_rel: str, source: Path, store_only: bool = False) -> tuple[str, str, int]:
        """登记一个包内文件，相同内容只存一份。返回 (包内路径, sha256, 字节数)。"""
        digest = sha256_file(source)
        known = blob_index.get(digest)
        if known is not None:
            return known, digest, source.stat().st_size
        blobs.append((bundle_rel, source, store_only))
        blob_index[digest] = bundle_rel
        return bundle_rel, digest, source.stat().st_size

    for log_path in logs:
        try:
            log = SessionLog(log_path)
        except PortError as exc:
            warnings.append(f"跳过无法解析的会话 {log_path.name}：{exc}")
            continue
        if wanted and log.id not in wanted and not any(log.id.startswith(w) for w in wanted):
            continue

        entry: dict = {
            "id": log.id,
            "logFormatVersion": log.version,
            "logName": log_path.name,
            "compression": "zstd" if log_path.name.endswith(".zstd") else "none",
            "title": log.title,
            "cwd": log.cwd,
            "createdAt": log.created_at,
            "updatedAt": log.updated_at,
            "origin": log.origin,
            "parentSession": log.parent,
            "agentPreset": log.preset,
            "isSeeded": log.is_seeded,
            "events": len(log.events),
            "bytes": len(log.raw_bytes),
            "sha256": log.sha256,
            "frames": log.frames,
            "tornTail": log.torn,
            "bundleLog": f"sessions/{encode_segment(log.id)}/{log_path.name}",
            "attachments": [],
            "files": [],
        }
        blobs.append((entry["bundleLog"], log_path, log_path.name.endswith(".zstd")))

        if not args.no_attachments:
            for digest in log.digests:
                if digest in seen_digests:
                    entry["attachments"].append(digest)
                    continue
                kind, path, names = store.locate(digest)
                if path is None:
                    if digest not in warned_digests:
                        warned_digests.add(digest)
                        warnings.append(f"附件 sha256:{digest} 在本机不存在（只保留引用）")
                    continue
                rel = (f"attachments/objects/{digest[:2]}/{digest}"
                       if kind == "image"
                       else f"attachments/file-objects/{digest[:2]}/{digest}")
                rel, _, _ = add_blob(rel, path)
                record: dict = {
                    "id": f"sha256:{digest}",
                    "kind": kind,
                    "sha256": digest,
                    "bytes": path.stat().st_size,
                    "bundlePath": rel,
                }
                if kind == "file":
                    record["names"] = names or ["file"]
                    aliases = []
                    for name in record["names"]:
                        alias = store.file_alias_path(digest, name)
                        if alias.is_file():
                            alias_rel = f"attachments/files/{digest[:2]}/{digest}/{name}"
                            alias_rel, _, _ = add_blob(alias_rel, alias)
                            aliases.append(alias_rel)
                    record["aliasPaths"] = aliases
                seen_digests[digest] = record
                attachments.append(record)
                entry["attachments"].append(digest)

        if not args.no_files:
            for original in log.produced:
                path = Path(original)
                if not args.allow_home_files and _is_inside(path, home):
                    continue
                if path.stat().st_size > args.max_file_bytes:
                    warnings.append(f"跳过过大产物（> {human_bytes(args.max_file_bytes)}）：{original}")
                    continue
                relative = _relative_for_bundle(original, log.cwd)
                key = f"{encode_segment(log.id)}/{relative}"
                if key in used_rel:
                    continue
                used_rel.add(key)
                rel = f"workspace-files/{key}"
                rel, digest, size = add_blob(rel, path)
                info = {"sessionId": log.id, "cwd": log.cwd, "path": original,
                        "bundlePath": rel, "bytes": size, "sha256": digest}
                entry["files"].append({"path": original, "bundlePath": rel})
                file_entries.append(info)

        sessions.append(entry)

    if not sessions:
        raise PortError("没有匹配到任何会话（检查 --session 过滤条件）")

    profile_files: list[dict] = []
    if args.include_profile:
        for name, path in _profile_files(home):
            rel = f"profile/{name}"
            rel, _, _ = add_blob(rel, path)
            profile_files.append({"name": name, "bundlePath": rel})

    # ---- 工作区源码树 ----
    workspace_mode = args.workspace
    cwd_path: Path | None = None
    if args.cwd:
        cwd_path = Path(args.cwd).expanduser().resolve()
    workspace: dict = {"root": None, "mode": "none", "entries": [], "skipped": [], "totalBytes": 0}
    if workspace_mode != "none":
        if cwd_path is None or not cwd_path.is_dir():
            warnings.append("未指定有效的 --cwd，跳过工作区源码节")
        else:
            walked, skipped_items, total_bytes, truncated = walk_workspace(
                cwd_path, workspace_mode, args.max_workspace_file_bytes, args.max_workspace_total_bytes)
            listed: list[dict] = []
            for item in walked:
                rel, digest, size = add_blob(f"workspace/{item['path']}", item["abs"])
                listed.append({"path": item["path"], "bundlePath": rel,
                               "bytes": size, "sha256": digest})
            workspace = {
                "root": str(cwd_path),
                "mode": workspace_mode,
                "entries": listed,
                "skipped": skipped_items[:500],
                "skippedCount": len(skipped_items),
                "totalBytes": total_bytes,
                "truncated": truncated,
            }
            if truncated:
                warnings.append("工作区达到总量上限，部分文件未打包")

    # ---- 记忆与配置 ----
    memory: dict = {"entries": []}
    if not args.no_memory:
        listed = []
        for spec in memory_specs(home, cwd_path, args.include_secrets):
            rel, digest, size = add_blob(spec["bundleRel"], spec["abs"])
            listed.append({"bundlePath": rel, "target": spec["targetRel"],
                           "mode": spec["mode"], "bytes": size, "sha256": digest})
        memory = {"entries": listed}

    manifest = {
        "format": BUNDLE_FORMAT,
        "formatVersion": BUNDLE_VERSION,
        "tool": f"{TOOL} {TOOL_VERSION}",
        "createdAt": now_iso(),
        "source": {
            "home": str(home),
            "cwd": str(cwd_path) if cwd_path is not None else None,
            "platform": platform.platform(),
            "python": platform.python_version(),
            "dshVersion": detect_dsh_version(),
        },
        "sections": {
            "sessions": True,
            "attachments": not args.no_attachments,
            "workspace": workspace_mode,
            "memory": not args.no_memory,
            "secrets": args.include_secrets,
        },
        "options": {
            "attachments": not args.no_attachments,
            "files": not args.no_files,
            "profile": args.include_profile,
        },
        "sessions": sessions,
        "attachments": attachments,
        "files": file_entries,
        "workspace": workspace,
        "memory": memory,
        "profile": profile_files,
        "warnings": warnings,
    }

    out = Path(args.output).expanduser().resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(out.name + ".part")
    try:
        with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, allowZip64=True, compresslevel=6) as zf:
            zf.writestr(MANIFEST, json.dumps(manifest, ensure_ascii=False, indent=2))
            zf.writestr("README.txt", _bundle_readme(manifest))
            for rel, path, already_compressed in blobs:
                info = zipfile.ZipInfo(rel, date_time=_dt.datetime.now().timetuple()[:6])
                info.compress_type = zipfile.ZIP_STORED if already_compressed else zipfile.ZIP_DEFLATED
                info.external_attr = 0o644 << 16
                with open(path, "rb") as fh, zf.open(info, "w") as dest:
                    shutil.copyfileobj(fh, dest, 1 << 20)
        os.replace(tmp, out)
    finally:
        if tmp.exists():
            tmp.unlink()

    print(f"已导出 → {out}")
    print(f"  会话 {len(sessions)} 个 · 事件 {sum(s['events'] for s in sessions)} 条")
    print(f"  附件 {len(attachments)} 个 · 会话产物 {len(file_entries)} 个"
          + (f" · profile {len(profile_files)} 个" if profile_files else ""))
    print(f"  工作区源码 {len(workspace['entries'])} 个（{workspace['mode']} 模式，"
          f"{human_bytes(workspace['totalBytes'])}）· 记忆条目 {len(memory['entries'])} 个")
    print(f"  打包大小 {human_bytes(out.stat().st_size)}")
    if args.session:
        print("  提示：过滤导出不含子代理会话，需要完整上下文请不加 --session")
    for warning in warnings:
        eprint(f"  ! {warning}")
    return 0


def _is_inside(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


def _bundle_readme(manifest: dict) -> str:
    lines = [
        "DeepSeek Harness 会话迁移包（dsh-port）",
        f"导出时间：{manifest['createdAt']}",
        f"来源：{manifest['source']['home']}  (DSH {manifest['source']['dshVersion']})",
        "",
        "导入：",
        "  python dsh-port.py import 本文件.zip --cwd <目标工作区绝对路径>",
        "  然后完全退出并重开 DeepSeek Harness，历史会话会出现在侧栏。",
        "",
        f"会话 {len(manifest['sessions'])} 个：",
    ]
    for item in manifest["sessions"][:300]:
        lines.append(f"  · {item['title']}  [{item['id']}]")
    if len(manifest["sessions"]) > 300:
        lines.append(f"  … 其余 {len(manifest['sessions']) - 300} 个见 {MANIFEST}")
    lines += [
        "",
        "包内结构：",
        "  sessions/<id>/session.v<N>.jsonl.zstd   会话原始日志（导出时逐字节保留）",
        "  attachments/objects|file-objects|files  会话引用过的图片与文件",
        "  workspace-files/<id>/<相对路径>          对话中生成/展示的工作区文件",
        "  profile/                                 可选：源机器的插件与模型配置",
    ]
    return "\n".join(lines) + "\n"


# --------------------------------------------------------------------------- #
# 读包 / 校验
# --------------------------------------------------------------------------- #

def read_bundle(bundle: Path) -> tuple[zipfile.ZipFile, dict]:
    if not bundle.is_file():
        raise PortError(f"找不到迁移包：{bundle}")
    zf = zipfile.ZipFile(bundle)
    try:
        raw = zf.read(MANIFEST)
    except KeyError as exc:
        zf.close()
        raise PortError(f"不是 dsh-port 迁移包（缺少 {MANIFEST}）：{bundle}") from exc
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except json.JSONDecodeError as exc:
        zf.close()
        raise PortError(f"{MANIFEST} 不是合法 JSON：{exc}") from exc
    if manifest.get("format") != BUNDLE_FORMAT:
        zf.close()
        raise PortError(f"迁移包格式未知：{manifest.get('format')!r}")
    if int(manifest.get("formatVersion") or 0) > BUNDLE_VERSION:
        zf.close()
        raise PortError("迁移包比本工具新，请更新 dsh-port.py")
    # v1 包没有 sections/workspace/memory：补空结构，后续逻辑统一处理
    manifest.setdefault("sections", {"sessions": True, "attachments": True, "workspace": "none", "memory": False})
    manifest.setdefault("workspace", {"root": None, "mode": "none", "entries": [], "skipped": []})
    manifest.setdefault("memory", {"entries": []})
    manifest.setdefault("sessions", [])
    manifest.setdefault("attachments", [])
    manifest.setdefault("files", [])
    return zf, manifest


def cmd_list(args: argparse.Namespace) -> int:
    bundle = Path(args.bundle).expanduser().resolve()
    zf, manifest = read_bundle(bundle)
    with zf:
        print(f"{manifest['tool']} · {manifest['createdAt']} · 来源 {manifest['source']['home']}")
        print(f"会话 {len(manifest['sessions'])} · 附件 {len(manifest['attachments'])} · "
              f"产物 {len(manifest['files'])} · 包 {human_bytes(bundle.stat().st_size)}")
        print("-" * 100)
        for item in sorted(manifest["sessions"], key=lambda s: -(s.get("updatedAt") or 0)):
            when = _dt.datetime.fromtimestamp((item.get("updatedAt") or 0) / 1000).strftime("%Y-%m-%d %H:%M")
            flags = []
            if item.get("origin") == "subagent":
                flags.append("子代理")
            if item.get("origin") == "side":
                flags.append("旁支")
            if item.get("cwd") is None:
                flags.append("无cwd")
            print(f"{when}  {item['events']:>5}条  {item['title'][:40]:<42}{' '.join(flags):<10}{item['id']}")
        if manifest.get("warnings"):
            print("-" * 100)
            for warning in manifest["warnings"]:
                print(f"! {warning}")
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    bundle = Path(args.bundle).expanduser().resolve()
    zf, manifest = read_bundle(bundle)
    problems: list[str] = []
    checked = 0
    with zf:
        names = set(zf.namelist())
        for item in manifest["sessions"]:
            rel = item["bundleLog"]
            if rel not in names:
                problems.append(f"{item['id']}: 包内缺少 {rel}")
                continue
            data = zf.read(rel)
            if hashlib.sha256(data).hexdigest() != item["sha256"]:
                problems.append(f"{item['id']}: 日志 sha256 不匹配（包被改动或损坏）")
                continue
            try:
                text, frames, torn = decompress_log(data)
                header = json.loads(text.split(b"\n", 1)[0])
            except Exception as exc:  # noqa: BLE001
                problems.append(f"{item['id']}: 日志无法解压/解析：{exc}")
                continue
            if header.get("id") != item["id"]:
                problems.append(f"{item['id']}: 头内 id 为 {header.get('id')!r}，与清单不符")
            if frames != item["frames"]:
                problems.append(f"{item['id']}: 帧数 {frames} != 清单 {item['frames']}")
            if torn:
                problems.append(f"{item['id']}: 日志尾部被截断（DSH 会丢弃未完成帧）")
            checked += 1
        for att in manifest["attachments"]:
            rel = att["bundlePath"]
            if rel not in names:
                problems.append(f"{att['id']}: 缺少 {rel}")
                continue
            if hashlib.sha256(zf.read(rel)).hexdigest() != att["sha256"]:
                problems.append(f"{att['id']}: 内容与摘要不符")
        for entry in manifest["files"]:
            rel = entry["bundlePath"]
            if rel not in names:
                problems.append(f"{rel}: 缺少产物文件")
                continue
            if hashlib.sha256(zf.read(rel)).hexdigest() != entry["sha256"]:
                problems.append(f"{rel}: 产物 sha256 与清单不符")
        for entry in manifest["workspace"].get("entries", []):
            rel = entry["bundlePath"]
            if rel not in names:
                problems.append(f"{entry['path']}: 缺少工作区文件")
                continue
            if hashlib.sha256(zf.read(rel)).hexdigest() != entry["sha256"]:
                problems.append(f"{entry['path']}: 工作区文件 sha256 不符")
        for entry in manifest["memory"].get("entries", []):
            rel = entry["bundlePath"]
            if rel not in names:
                problems.append(f"{entry['target']}: 缺少记忆文件")
                continue
            if hashlib.sha256(zf.read(rel)).hexdigest() != entry["sha256"]:
                problems.append(f"{entry['target']}: 记忆文件 sha256 不符")
    print(f"校验完成：{checked} 个会话 · {len(manifest['attachments'])} 个附件 · "
          f"{len(manifest['files'])} 个产物 · {len(manifest['workspace'].get('entries', []))} 个工作区文件 · "
          f"{len(manifest['memory'].get('entries', []))} 个记忆文件")
    if problems:
        for problem in problems:
            eprint(f"  ! {problem}")
        return 1
    print("全部通过 ✔")
    return 0


# --------------------------------------------------------------------------- #
# 导入
# --------------------------------------------------------------------------- #

def _target_compression(home: Path, override: str | None) -> str:
    if override in ("zstd", "none"):
        return override
    root = home / "sessions"
    saw_plain = saw_zstd = False
    if root.is_dir():
        for path in root.rglob("session*.jsonl*"):
            if path.name.endswith(".zstd"):
                saw_zstd = True
            elif path.name.endswith(".jsonl"):
                saw_plain = True
    if saw_plain and not saw_zstd:
        return "none"
    return "zstd"


def _rewrite_header_text(plain: bytes, cwd: str | None, preset: str | None) -> bytes:
    first_break = plain.find(b"\n")
    head = plain if first_break < 0 else plain[:first_break]
    tail = b"" if first_break < 0 else plain[first_break:]
    header = json.loads(head)
    if cwd is not None:
        header["cwd"] = cwd
    if preset is not None:
        if preset == "":
            header.pop("agentPreset", None)
        else:
            header["agentPreset"] = preset
    body = json.dumps(header, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + tail
    return body if body.endswith(b"\n") else body + b"\n"


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".dsh-port-", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _extract(zf: zipfile.ZipFile, rel: str, dest: Path, expect: str | None) -> bool:
    """把包内条目写到 dest；返回是否真的写了。"""
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.exists() and expect is not None and sha256_file(dest) == expect:
        return False
    fd, tmp = tempfile.mkstemp(dir=str(dest.parent), prefix=".dsh-port-", suffix=".tmp")
    digest = hashlib.sha256()
    try:
        with zf.open(rel) as src, os.fdopen(fd, "wb") as out:
            for chunk in iter(lambda: src.read(1 << 20), b""):
                digest.update(chunk)
                out.write(chunk)
            out.flush()
            os.fsync(out.fileno())
        if expect is not None and digest.hexdigest() != expect:
            raise PortError(f"{rel}: 内容校验失败（迁移包损坏）")
        os.replace(tmp, dest)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return True


def _attach_to_workspace(home: Path, cwd: Path, session_ids: list[str]) -> str:
    """兼容入口：合并 workspace.json（内部走 _merge_workspace_store）。"""
    store_path = home / "storages" / "workspace.json"
    incoming = store_path.read_bytes() if store_path.is_file() else None
    data, _ = _merge_workspace_store(incoming, None, cwd, session_ids)
    _atomic_write(store_path, data)
    return f"已挂载到工作区：{len(session_ids)} 个会话"


def _merge_workspace_store(existing_raw: bytes | None, incoming_raw: bytes | None,
                           target_cwd: Path | None, session_ids: list[str]) -> tuple[bytes, str]:
    """合并工作区归属：按路径匹配工作区，会话 id 取并集。返回 (新字节, 工作区 id)。"""
    if existing_raw is None:
        data: dict = {"unit": {"name": "workspace", "version": 2}, "global": {}, "tables": {"workspaces": {}}}
    else:
        data = json.loads(existing_raw.decode("utf-8"))
    incoming: dict = json.loads(incoming_raw.decode("utf-8")) if incoming_raw else {"tables": {"workspaces": {}}}
    global_state = data.setdefault("global", {})
    tables = data.setdefault("tables", {})
    workspaces = tables.setdefault("workspaces", {})
    incoming_ws = incoming.get("tables", {}).get("workspaces", {})
    key_path = target_cwd.resolve() if target_cwd is not None else None

    target_id: str | None = None
    if key_path is not None:
        for wid, record in workspaces.items():
            try:
                if Path(record.get("path", "")).resolve() == key_path:
                    target_id = wid
                    break
            except OSError:
                continue
        if target_id is None:
            for wid, record in incoming_ws.items():
                try:
                    if Path(record.get("path", "")).resolve() == key_path:
                        target_id = wid
                        break
                except OSError:
                    continue
    if target_id is None:
        target_id = str(uuid.uuid4())
        source_record = next(iter(incoming_ws.values()), {})
        workspaces[target_id] = {
            "path": str(key_path) if key_path is not None else source_record.get("path"),
            "title": source_record.get("title") or (key_path.name if key_path is not None else "workspace"),
            "sessionIds": [],
            "createdAt": now_iso(),
            "updatedAt": now_iso(),
        }
    record = workspaces[target_id]
    record["sessionIds"] = record.get("sessionIds") or []
    incoming_order = [sid for item in incoming_ws.values() for sid in (item.get("sessionIds") or [])]
    merged: list[str] = []
    for sid in [*incoming_order, *record["sessionIds"], *session_ids]:
        if sid not in merged:
            merged.append(sid)
    record["sessionIds"] = merged
    record["updatedAt"] = now_iso()
    ids = global_state.setdefault("workspaceIds", [])
    if target_id not in ids:
        ids.append(target_id)
    global_state.setdefault("defaultWorkspaceId", target_id)
    global_state["initialized"] = True
    return json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8"), target_id


def cmd_import(args: argparse.Namespace) -> int:
    bundle = Path(args.bundle).expanduser().resolve()
    home = resolve_home(args.home)
    zf, manifest = read_bundle(bundle)

    target_cwd: Path | None = None
    if not args.keep_cwd:
        raw = args.cwd or os.getcwd()
        target_cwd = Path(raw).expanduser().resolve()
        if not target_cwd.is_dir():
            raise PortError(f"目标工作区不存在或是文件：{target_cwd}\n先创建它，或用 --keep-cwd")
    compression = _target_compression(home, args.compression)

    wanted = list(args.session or [])
    selected = [item for item in manifest["sessions"]
                if not wanted or item["id"] in wanted
                or any(item["id"].startswith(w) for w in wanted)]
    if not selected:
        raise PortError("迁移包里没有匹配 --session 的会话")

    store = AttachmentStore(home)
    plans: list[dict] = []
    for item in selected:
        item_cwd = item.get("cwd")
        if target_cwd is not None and item_cwd is not None:
            cwd = str(target_cwd)
        else:
            cwd = item_cwd  # 无 cwd 的会话只能留在 _no-cwd
        version = int(item.get("logFormatVersion") or 4)
        name = log_basename(version) + (".zstd" if compression == "zstd" else "")
        plans.append({"item": item, "cwd": cwd, "dest": session_dir(home, cwd, item["id"]) / name})

    if args.dry_run:
        print(f"[dry-run] home = {home}")
        print(f"[dry-run] 日志压缩方式 = {compression}")
        for plan in plans:
            state = "已存在(跳过)" if plan["dest"].exists() and not args.overwrite else "写入"
            print(f"  {state:<12} {plan['item']['id']} → {plan['dest']}")
        print(f"[dry-run] 附件 {len(manifest['attachments'])} · 产物 {len(manifest['files'])} · "
              f"工作区 {len(manifest['workspace'].get('entries', []))} · "
              f"记忆 {len(manifest['memory'].get('entries', []))}")
        print(f"[dry-run] 工作区还原 = {not args.no_workspace}，记忆还原 = {not args.no_memory}")
        zf.close()
        return 0

    imported: list[str] = []
    skipped: list[str] = []
    warnings: list[str] = list(manifest.get("warnings") or [])
    restored_files: list[str] = []

    with zf:
        for plan in plans:
            item = plan["item"]
            dest: Path = plan["dest"]
            if dest.exists() and not args.overwrite:
                skipped.append(item["id"])
                continue
            data = zf.read(item["bundleLog"])
            log = SessionLog(data=data, label=item["bundleLog"])
            if log.sha256 != item["sha256"]:
                raise PortError(f"{item['id']}: 迁移包里的日志校验失败")
            if log.id != item["id"]:
                raise PortError(f"{item['id']}: 头内 id 与清单不一致，拒绝导入")

            rewrite_cwd = target_cwd is not None and log.cwd is not None and not args.keep_cwd
            rewrite_preset = args.preset if args.preset is not None else None
            if not rewrite_cwd and rewrite_preset is None:
                out_bytes = data
            else:
                plain = _rewrite_header_text(log.plain, str(target_cwd) if rewrite_cwd else None,
                                             rewrite_preset)
                out_bytes = compress_log(plain) if compression == "zstd" else plain
            _atomic_write(dest, out_bytes)

            # 回读校验：能解压、首行是同一会话
            verify = SessionLog(data=dest.read_bytes(), label=str(dest))
            if verify.id != item["id"]:
                raise PortError(f"{item['id']}: 写入后回读不一致，已中止（{dest}）")

            cache = home / "storages" / "session_projcache" / "sessions" / f"{item['id']}.json"
            try:
                cache.unlink()
            except FileNotFoundError:
                pass
            except OSError as exc:
                warnings.append(f"删除旧投影缓存失败（不影响导入）：{cache}：{exc}")
            imported.append(item["id"])

        restored_att = 0
        for att in manifest["attachments"]:
            digest = att["sha256"]
            if att["kind"] == "image":
                if _extract(zf, att["bundlePath"], store.image_path(digest), digest):
                    restored_att += 1
            else:
                if _extract(zf, att["bundlePath"], store.file_object_path(digest), digest):
                    restored_att += 1
                aliases = att.get("aliasPaths") or []
                for alias_rel in aliases:
                    name = Path(alias_rel).name
                    _extract(zf, alias_rel, store.file_alias_path(digest, name), digest)

        if args.files_target != "skip":
            for entry in manifest["files"]:
                original = Path(entry["path"])
                source_cwd = Path(entry["cwd"]) if entry.get("cwd") else None
                if args.files_target == "subdir" and target_cwd is not None:
                    dest = target_cwd / (args.files_dir or "dsh-imported") / Path(entry["bundlePath"]).name
                elif target_cwd is not None:
                    relative: Path | None = None
                    if source_cwd is not None:
                        try:
                            relative = original.relative_to(source_cwd)
                        except ValueError:
                            relative = None
                    dest = (target_cwd / relative if relative is not None
                            else target_cwd / "dsh-imported" / _relative_for_bundle(str(original), None))
                else:
                    dest = original  # --keep-cwd：还原到记录的原始路径
                if dest.exists() and sha256_file(dest) == entry["sha256"]:
                    continue
                if dest.exists():
                    stem, suffix = dest.stem, dest.suffix
                    index = 1
                    while True:
                        candidate = dest.with_name(f"{stem}.imported{index}{suffix}")
                        if not candidate.exists():
                            dest = candidate
                            break
                        index += 1
                _extract(zf, entry["bundlePath"], dest, entry["sha256"])
                restored_files.append(str(dest))

        # ---- 工作区源码树 ----
        restored_workspace = 0
        workspace_identical = 0
        workspace_conflicts: list[str] = []
        if not args.no_workspace:
            for entry in manifest["workspace"].get("entries", []):
                base = target_cwd if target_cwd is not None else (
                    Path(manifest["workspace"]["root"]) if manifest["workspace"].get("root") else None)
                if base is None:
                    warnings.append(f"{entry['path']}: 没有目标工作区，跳过")
                    continue
                dest = base / entry["path"]
                if dest.exists():
                    if sha256_file(dest) == entry["sha256"]:
                        workspace_identical += 1
                        continue
                    if not args.force_workspace:
                        stem, suffix = dest.stem, dest.suffix
                        index = 1
                        while True:
                            candidate = dest.with_name(f"{stem}.imported{index}{suffix}")
                            if not candidate.exists():
                                dest = candidate
                                break
                            index += 1
                        workspace_conflicts.append(entry["path"])
                        _extract(zf, entry["bundlePath"], dest, entry["sha256"])
                        restored_files.append(str(dest))
                        continue
                _extract(zf, entry["bundlePath"], dest, entry["sha256"])
                restored_workspace += 1

        # ---- 记忆与配置 ----
        memory_restored = memory_sidecar = memory_merged = 0
        memory_targets: list[str] = []
        if not args.no_memory:
            for entry in manifest["memory"].get("entries", []):
                data = zf.read(entry["bundlePath"])
                if hashlib.sha256(data).hexdigest() != entry["sha256"]:
                    raise PortError(f"{entry['target']}: 记忆文件校验失败")
                if entry["mode"] == "merge" and entry["target"] == "storages/workspace.json":
                    store_path = home / entry["target"]
                    existing = store_path.read_bytes() if store_path.is_file() else None
                    merged, _ = _merge_workspace_store(existing, data, target_cwd, imported)
                    if existing is not None:
                        backup = store_path.with_name("workspace.json.dsh-port.bak")
                        if not backup.exists():
                            backup.parent.mkdir(parents=True, exist_ok=True)
                            backup.write_bytes(existing)
                    _atomic_write(store_path, merged)
                    memory_merged += 1
                    memory_targets.append(entry["target"])
                    continue
                dest = home / entry["target"]
                if dest.is_file():
                    existing_bytes = dest.read_bytes()
                    if existing_bytes == data:
                        continue
                    backup = dest.with_name(dest.name + ".dsh-port.bak")
                    if not backup.exists():
                        backup.write_bytes(existing_bytes)
                    if not args.force_memory:
                        sidecar = dest.with_name(dest.name + ".dsh-port-imported")
                        _atomic_write(sidecar, data)
                        memory_sidecar += 1
                        memory_targets.append(entry["target"] + ".dsh-port-imported")
                        continue
                _atomic_write(dest, data)
                memory_restored += 1
                memory_targets.append(entry["target"])

    print(f"已导入到 DSH home：{home}")
    print(f"  目标工作目录：{target_cwd if target_cwd is not None else '（保留原 cwd）'}")
    print(f"  日志压缩方式：{compression}")
    print(f"  会话 {len(imported)} 个" + (f" · 已存在跳过 {len(skipped)} 个" if skipped else ""))
    print(f"  附件恢复 {restored_att} 个 · 产物落盘 {len(restored_files)} 个")
    print(f"  工作区源码还原 {restored_workspace}/{len(manifest['workspace'].get('entries', []))} 个"
          + (f" · 已一致 {workspace_identical} 个" if workspace_identical else "")
          + (f" · {len(workspace_conflicts)} 个冲突另存为 .importedN" if workspace_conflicts else ""))
    print(f"  记忆还原 {memory_restored} 个"
          + (f" · 旁挂 {memory_sidecar} 个" if memory_sidecar else "")
          + (f" · 合并工作区归属 {memory_merged} 处" if memory_merged else ""))
    if restored_files[:5]:
        for path in restored_files[:5]:
            print(f"    · {path}")
        if len(restored_files) > 5:
            print(f"    … 其余 {len(restored_files) - 5} 个")
    if args.attach_workspace and target_cwd is not None and imported:
        print("  " + _attach_to_workspace(home, target_cwd, imported))
    for warning in warnings:
        eprint(f"  ! {warning}")
    if skipped:
        eprint(f"  ! 已存在的会话未覆盖：{', '.join(skipped)}（加 --overwrite 可替换）")
    print("\n下一步：完全退出并重新打开 DeepSeek Harness，历史会话即出现在侧栏；"
          "\n被引用的图片/文件已就位，可在原话题里继续接话。")
    if manifest.get("profile"):
        print(f"提示：包内带了源机器 profile 配置，需要时手动比对 {home}/profiles/<profile>/cordis.patch.yml")
    return 0


# --------------------------------------------------------------------------- #
# CLI
# --------------------------------------------------------------------------- #

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="dsh-port.py",
        description="DeepSeek Harness 历史对话 + 附件 + 产物 的导出/导入工具",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument("--home", help="DSH home（默认 $DSH_HOME 或 ~/.dsh）")
    sub = parser.add_subparsers(dest="command", required=True)

    exp = sub.add_parser("export", help="导出会话与产物到 ZIP")
    exp.add_argument("-o", "--output", default="dsh-bundle.zip", help="输出文件（默认 dsh-bundle.zip）")
    exp.add_argument("--session", action="append", help="只导出指定会话（可多次，支持 id 前缀）")
    exp.add_argument("--no-attachments", action="store_true", help="不打包图片/文件附件")
    exp.add_argument("--no-files", action="store_true", help="不打包对话生成的工作区文件")
    exp.add_argument("--allow-home-files", action="store_true", help="允许把 DSH home 内的文件当产物打包")
    exp.add_argument("--include-profile", action="store_true", help="带上 profiles/*/cordis.patch.yml")
    exp.add_argument("--max-file-bytes", type=int, default=256 * 1024 * 1024,
                     help="单个产物大小上限（默认 256MiB）")
    exp.add_argument("--cwd", help="工作区根目录（导出工作区源码与工作区 AGENTS.md）")
    exp.add_argument("--workspace", choices=("source", "all", "none"), default="source",
                     help="工作区模式：source 仅文本/代码（默认）/ all 全量 / none 不导出")
    exp.add_argument("--no-memory", action="store_true", help="不导出记忆与配置")
    exp.add_argument("--include-secrets", action="store_true",
                     help="把 .credentials.yaml 也打进去（默认不含）")
    exp.add_argument("--max-workspace-file-bytes", type=int, default=8 * 1024 * 1024,
                     help="工作区单文件上限（默认 8MiB）")
    exp.add_argument("--max-workspace-total-bytes", type=int, default=2 * 1024 * 1024 * 1024,
                     help="工作区总量上限（默认 2GiB）")
    exp.set_defaults(func=cmd_export)

    imp = sub.add_parser("import", help="把迁移包导入本机 DSH")
    imp.add_argument("bundle", help="dsh-port 迁移包 zip")
    imp.add_argument("--cwd", help="导入后的工作目录（绝对路径；省略则用当前目录）")
    imp.add_argument("--keep-cwd", action="store_true", help="保留原 cwd（同机/路径一致时用）")
    imp.add_argument("--session", action="append", help="只导入指定会话（可多次，支持 id 前缀）")
    imp.add_argument("--overwrite", action="store_true", help="覆盖已存在的同名会话")
    imp.add_argument("--preset", help="强制改写 agentPreset（传空串表示清除）")
    imp.add_argument("--compression", choices=("zstd", "none"), help="目标日志压缩方式（默认自动探测）")
    imp.add_argument("--files-target", choices=("workspace", "subdir", "skip"), default="workspace",
                     help="产物还原：按原相对路径（默认）/ 集中到子目录 / 不还原")
    imp.add_argument("--files-dir", default="dsh-imported", help="--files-target subdir 的子目录名")
    imp.add_argument("--attach-workspace", action="store_true",
                     help="同时写入 workspace.json 的会话归属（先退出 DSH）")
    imp.add_argument("--no-workspace", action="store_true", help="不还原工作区源码树")
    imp.add_argument("--no-memory", action="store_true", help="不还原记忆与配置")
    imp.add_argument("--force-workspace", action="store_true",
                     help="工作区文件冲突时直接覆盖（默认另存为 .importedN）")
    imp.add_argument("--force-memory", action="store_true",
                     help="记忆文件冲突时直接覆盖（默认旁挂 .dsh-port-imported）")
    imp.add_argument("--dry-run", action="store_true", help="只打印计划，不落盘")
    imp.set_defaults(func=cmd_import)

    lst = sub.add_parser("list", help="查看迁移包内容")
    lst.add_argument("bundle")
    lst.set_defaults(func=cmd_list)

    ver = sub.add_parser("verify", help="校验迁移包完整性")
    ver.add_argument("bundle")
    ver.set_defaults(func=cmd_verify)
    return parser


def main(argv: list[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # 中文输出不受控制台代码页影响
        except (AttributeError, OSError):
            pass
    args = build_parser().parse_args(argv)
    try:
        return args.func(args)
    except PortError as exc:
        eprint(f"错误：{exc}")
        return 2
    except KeyboardInterrupt:
        eprint("已取消")
        return 130


if __name__ == "__main__":
    sys.exit(main())
