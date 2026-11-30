#!/usr/bin/env python3
"""
AegisHSK — Reusable Dynamic 90-Second 1080p 30fps Broadcast Demo Video Generator.

Dynamically reads live deployed contract addresses & explorer TX hashes from:
  1. deployments.json (primary source of truth)
  2. contracts/broadcast/DeployAegis.s.sol/133/run-latest.json (automatic fallback if present)

Pipeline (100% FREE local tools, ZERO paid APIs):
  1. Reads live deployment registry & adapts voiceover + visual proof tables automatically.
  2. Captures real high-res interactive screenshots of https://ngominhtam1998.github.io/aegis-hsk/
     via native headless Chrome DevTools Protocol (CDP) using aiohttp (zero Node/Puppeteer dep).
  3. Synthesizes crisp broadcast narration via FREE Microsoft Edge TTS (en-US-BrianMultilingualNeural),
     audits pronunciation via local faster-whisper, mixes evolving ambient synth pad, and masters via
     2-pass linear FFmpeg loudnorm (-14.0 LUFS, TP -1.5 dBFS).
  4. Renders deterministic 1920x1080 @ 30fps H.264 High (bt709) + AAC 48kHz stereo MP4 with +faststart.
  5. Extracts true encoded Frame 0 (demo/qa/frame0.jpg) + 3x3 contact sheet (demo/qa/contact_sheet.jpg)
     and prints ffprobe + ebur128 QA verification stats.

Usage:
  python scripts/build_demo_video.py           # Full build + QA
  python scripts/build_demo_video.py --preview # Fast 9-frame preview PNGs only
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import html
import json
import math
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import wave
from pathlib import Path
from typing import Any

import aiohttp
import edge_tts
import numpy as np

REPO_ROOT = Path(__file__).resolve().parent.parent
DEPLOYMENTS_PATH = REPO_ROOT / "deployments.json"
BROADCAST_FALLBACK = REPO_ROOT / "contracts" / "broadcast" / "DeployAegis.s.sol" / "133" / "run-latest.json"
DEMO_DIR = REPO_ROOT / "demo"
BUILD_DIR = DEMO_DIR / "build"
CAP_DIR = BUILD_DIR / "captures"
AUDIO_DIR = BUILD_DIR / "audio"
QA_DIR = DEMO_DIR / "qa"
OUT_MP4 = DEMO_DIR / "aegis_hsk_demo_90s.mp4"

LIVE_WEB_URL = "https://ngominhtam1998.github.io/aegis-hsk/"
GITHUB_URL = "https://github.com/ngominhtam1998/aegis-hsk"

VOICE = "en-US-BrianMultilingualNeural"
VOICE_RATE = "+10%"
FPS = 30


def short_hex(val: str | None, head: int = 8, tail: int = 6) -> str:
    if not val:
        return "pending"
    s = str(val).strip()
    if len(s) <= head + tail + 3:
        return s
    return f"{s[:head]}...{s[-tail:]}"


def find_browser() -> str:
    candidates = [
        os.environ.get("CHROME_BIN", ""),
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        shutil.which("google-chrome") or "",
        shutil.which("chromium") or "",
        shutil.which("chrome") or "",
    ]
    for c in candidates:
        if c and Path(c).exists():
            return c
    raise RuntimeError("No Chromium/Chrome/Edge executable found. Set CHROME_BIN env var.")


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def probe_duration(path: Path) -> float:
    out = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(path),
        ],
        text=True,
    ).strip()
    return float(out)


def load_deployment_state() -> dict[str, Any]:
    """Load deployments.json and optionally enrich from Forge broadcast run-latest.json."""
    data = json.loads(DEPLOYMENTS_PATH.read_text(encoding="utf-8"))
    t133 = data.get("networks", {}).get("testnet133", {})
    m177 = data.get("networks", {}).get("mainnet177", {})

    contracts = dict(t133.get("contracts") or {})
    predicted = dict(t133.get("predictedAddresses") or {})
    proof_txs = list(t133.get("proofTransactions") or [])

    # If deployments.json still has null contracts but a live broadcast artifact exists, auto-extract it
    if not contracts.get("AegisTradingVault") and BROADCAST_FALLBACK.exists():
        try:
            bc = json.loads(BROADCAST_FALLBACK.read_text(encoding="utf-8"))
            txs = bc.get("transactions") or []
            receipts = {r.get("transactionHash"): r for r in (bc.get("receipts") or []) if isinstance(r, dict)}
            for tx in txs:
                cname = tx.get("contractName")
                caddr = tx.get("contractAddress")
                thash = tx.get("hash")
                ttype = tx.get("transactionType", "")
                fn = tx.get("function") or ttype
                if ttype == "CREATE" and cname in ("MockUSDT", "MockWHSK", "MockHskSwapRouter", "AegisTradingVault") and caddr:
                    contracts[cname] = caddr
                if thash:
                    rec = receipts.get(thash, {})
                    blk = rec.get("blockNumber")
                    blk_int = int(blk, 16) if isinstance(blk, str) and blk.startswith("0x") else blk
                    label = f"Deploy {cname}" if ttype == "CREATE" else str(fn).split("(")[0]
                    proof_txs.append({"label": label, "hash": thash, "block": blk_int})
        except Exception as exc:
            print(f"[warn] Could not parse broadcast fallback: {exc}")

    live_deployed = bool(contracts.get("AegisTradingVault"))
    return {
        "raw": data,
        "live_deployed": live_deployed,
        "testnet": {
            "chainId": t133.get("chainId", 133),
            "rpcUrl": t133.get("rpcUrl", "https://testnet.hsk.xyz"),
            "explorerUrl": t133.get("explorerUrl", "https://testnet-explorer.hskchain.net"),
            "deployer": t133.get("deployerAddress", "0xC5c12d8411C0E1a7612340F0CBb76036Bfd02C4F"),
            "contracts": contracts,
            "predicted": predicted,
            "proofTransactions": proof_txs,
            "status": "LIVE_DEPLOYED_ONCHAIN" if live_deployed else t133.get("status", "READY_FOR_BROADCAST"),
        },
        "mainnet": {
            "chainId": m177.get("chainId", 177),
            "rpcUrl": m177.get("rpcUrl", "https://mainnet.hsk.xyz"),
            "explorerUrl": m177.get("explorerUrl", "https://hashkey.blockscout.com"),
            "contracts": m177.get("contracts") or {},
        },
    }


class CDPBrowser:
    """Minimal pure-Python Chrome DevTools Protocol driver over aiohttp WebSocket."""

    def __init__(self, width: int = 1920, height: int = 1080):
        self.width = width
        self.height = height
        self.proc: subprocess.Popen[bytes] | None = None
        self.tmp_dir: str | None = None
        self.session: aiohttp.ClientSession | None = None
        self.ws: aiohttp.ClientWebSocketResponse | None = None
        self._msg_id = 0

    async def __aenter__(self) -> "CDPBrowser":
        chrome = find_browser()
        port = free_port()
        self.tmp_dir = tempfile.mkdtemp(prefix="aegis_cdp_")
        cmd = [
            chrome,
            "--headless=new",
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-gpu-vsync",
            "--disable-dev-shm-usage",
            "--hide-scrollbars",
            f"--window-size={self.width},{self.height}",
            f"--remote-debugging-port={port}",
            f"--user-data-dir={self.tmp_dir}",
            "about:blank",
        ]
        self.proc = subprocess.Popen(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.session = aiohttp.ClientSession()

        ws_url = None
        deadline = time.time() + 20.0
        while time.time() < deadline:
            try:
                async with self.session.get(f"http://127.0.0.1:{port}/json/list", timeout=aiohttp.ClientTimeout(total=2)) as r:
                    targets = await r.json()
                    for t in targets:
                        if t.get("type") == "page" and t.get("webSocketDebuggerUrl"):
                            ws_url = t["webSocketDebuggerUrl"]
                            break
                    if ws_url:
                        break
            except Exception:
                await asyncio.sleep(0.25)

        if not ws_url:
            raise RuntimeError("Failed to attach to headless Chrome CDP endpoint.")

        self.ws = await self.session.ws_connect(ws_url, max_msg_size=64 * 1024 * 1024)
        await self.send("Page.enable")
        await self.send("Runtime.enable")
        await self.set_viewport(self.width, self.height, 1.0)
        return self

    async def __aexit__(self, *exc: Any) -> None:
        try:
            if self.ws:
                await self.ws.close()
        except Exception:
            pass
        try:
            if self.session:
                await self.session.close()
        except Exception:
            pass
        if self.proc:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=5)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
        if self.tmp_dir:
            shutil.rmtree(self.tmp_dir, ignore_errors=True)

    async def send(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        assert self.ws is not None
        self._msg_id += 1
        cid = self._msg_id
        payload: dict[str, Any] = {"id": cid, "method": method}
        if params:
            payload["params"] = params
        await self.ws.send_json(payload)
        while True:
            msg = await self.ws.receive()
            if msg.type == aiohttp.WSMsgType.TEXT:
                data = json.loads(msg.data)
                if data.get("id") == cid:
                    if "error" in data:
                        raise RuntimeError(f"CDP error on {method}: {data['error']}")
                    return data.get("result", {})
            elif msg.type in (aiohttp.WSMsgType.CLOSED, aiohttp.WSMsgType.ERROR):
                raise RuntimeError(f"CDP WebSocket closed unexpectedly during {method}")

    async def set_viewport(self, w: int, h: int, dpr: float = 1.0) -> None:
        await self.send(
            "Emulation.setDeviceMetricsOverride",
            {"width": w, "height": h, "deviceScaleFactor": dpr, "mobile": False},
        )

    async def navigate(self, url: str, wait_sec: float = 2.0) -> None:
        await self.send("Page.navigate", {"url": url})
        # Wait until document.readyState == complete
        for _ in range(80):
            res = await self.eval_js("document.readyState")
            if res == "complete":
                break
            await asyncio.sleep(0.15)
        await asyncio.sleep(wait_sec)

    async def eval_js(self, expr: str, await_promise: bool = False) -> Any:
        res = await self.send(
            "Runtime.evaluate",
            {"expression": expr, "returnByValue": True, "awaitPromise": await_promise},
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    async def screenshot_bytes(self, fmt: str = "png", quality: int = 92) -> bytes:
        params: dict[str, Any] = {"format": fmt, "fromSurface": True}
        if fmt == "jpeg":
            params["quality"] = quality
        res = await self.send("Page.captureScreenshot", params)
        return base64.b64decode(res["data"])


async def capture_live_webapp(dep: dict[str, Any]) -> dict[str, Path]:
    """Capture 4 crisp interactive views of the live AegisHSK web dashboard."""
    CAP_DIR.mkdir(parents=True, exist_ok=True)
    files = {
        "web_hero": CAP_DIR / "web_hero_rails.png",
        "web_policy": CAP_DIR / "web_policy_signal.png",
        "web_attack": CAP_DIR / "web_attack_breaker.png",
        "web_registry": CAP_DIR / "web_registry.png",
    }

    print(f"[capture] Opening live AegisHSK web app: {LIVE_WEB_URL}")
    async with CDPBrowser(1440, 860) as br:
        await br.set_viewport(1440, 860, 2.0)
        await br.navigate(LIVE_WEB_URL, wait_sec=3.5)

        # Wait up to 6s for live HSK RPC telemetry pills to finish syncing
        for _ in range(15):
            blk = await br.eval_js("document.getElementById('testnetBlock')?.innerText || ''")
            if blk and "syncing" not in blk.lower():
                break
            await asyncio.sleep(0.4)

        # If live vault address is deployed, reflect it cleanly in the vault address input and click Read On-Chain
        live_vault = dep["testnet"]["contracts"].get("AegisTradingVault")
        if live_vault:
            await br.eval_js(
                f"(() => {{ const el = document.getElementById('vaultAddressInput'); if (el) el.value = {json.dumps(live_vault)}; }})()"
            )
            await asyncio.sleep(0.2)

        # 1. Hero + KPIs + 7 Atomic Risk Rails
        await br.eval_js("window.scrollTo(0, 0)")
        await asyncio.sleep(0.4)
        files["web_hero"].write_bytes(await br.screenshot_bytes("png"))
        print("  captured web_hero_rails.png")

        # 2. NL Policy Compiler + Multi-Signal Quantitative AI Engine (click Run AI Signal!)
        await br.eval_js("""
            (() => {
              const preset = document.querySelector('.preset-btn');
              if (preset) preset.click();
              const sig = document.getElementById('runSignalBtn');
              if (sig) sig.click();
            })()
        """)
        await asyncio.sleep(0.9)
        y_pol = await br.eval_js("""
            (() => {
              const el = document.querySelector('.main-grid');
              return el ? Math.max(0, Math.round(el.getBoundingClientRect().top + window.scrollY - 22)) : 520;
            })()
        """)
        await br.eval_js(f"window.scrollTo(0, {int(y_pol or 520)})")
        await asyncio.sleep(0.4)
        files["web_policy"].write_bytes(await br.screenshot_bytes("png"))
        print("  captured web_policy_signal.png")

        # 3. Trigger live Adversarial Attacks (Oversize + Sandwich + 4x Flash Crash to trip breaker!) & Owner Withdraw while Tripped!
        await br.eval_js("""
            (() => {
              const click = (id) => { const b = document.getElementById(id); if (b) b.click(); };
              click('atkOversizeBtn');
              click('atkSandwichBtn');
              click('atkCrashBtn');
              click('atkCrashBtn');
              click('atkCrashBtn');
              click('atkCrashBtn');
              click('ownerWithdrawBtn');
            })()
        """)
        await asyncio.sleep(0.8)
        y_atk = await br.eval_js("""
            (() => {
              const el = document.getElementById('atkOversizeBtn')?.closest('.panel');
              return el ? Math.max(0, Math.round(el.getBoundingClientRect().top + window.scrollY - 240)) : 820;
            })()
        """)
        await br.eval_js(f"window.scrollTo(0, {int(y_atk or 820)})")
        await asyncio.sleep(0.4)
        files["web_attack"].write_bytes(await br.screenshot_bytes("png"))
        print("  captured web_attack_breaker.png")

        # 4. Contract Registry & Verification Proofs Table
        y_reg = await br.eval_js("""
            (() => {
              const el = document.getElementById('deploymentsTableBody')?.closest('.panel');
              return el ? Math.max(0, Math.round(el.getBoundingClientRect().top + window.scrollY - 30)) : 1400;
            })()
        """)
        await br.eval_js(f"window.scrollTo(0, {int(y_reg or 1400)})")
        await asyncio.sleep(0.4)
        files["web_registry"].write_bytes(await br.screenshot_bytes("png"))
        print("  captured web_registry.png")

    return files


def build_narration_beats(dep: dict[str, Any]) -> list[dict[str, str]]:
    """Build 5 crisp beats (~90s total) with phonetic clarity & dynamic live-deployment narration."""
    live = dep["live_deployed"]

    if live:
        b4_tts = (
            "Every claim is verified in tests and live on-chain: thirty passing Foundry tests with four thousand fuzz runs, "
            "twelve passing AI agent tests, and twenty live transactions on HashKey Chain Testnet one thirty-three — "
            "proving guarded swaps, live circuit breaker latching, and owner withdrawal while tripped."
        )
    else:
        b4_tts = (
            "Every claim is mathematically verified: thirty passing Foundry tests with four thousand fuzz runs, "
            "twelve passing AI agent tests, live HashKey Mainnet one seventy-seven V3 pool pricing, "
            "and passing fork simulations on Testnet one thirty-three and Mainnet one seventy-seven."
        )

    return [
        {
            "id": "beat1",
            "chapter": "01 · Hook & Problem",
            "tts": (
                "Handing a raw private key to an AI trading bot is one hallucination away from total wallet drain. "
                "Meet Aegis HSK: non-custodial EVM risk rails for AI agents on HashKey Chain."
            ),
        },
        {
            "id": "beat2",
            "chapter": "02 · 7 EVM Risk Rails",
            "tts": (
                "Aegis Trading Vault separates owner custody from AI execution. "
                "Every swap must pass seven atomic Solidity rails in one transaction: "
                "emergency pause with unlocked owner withdrawals, a dead-man switch heartbeat, router and token allowlists with hardcoded vault recipient, "
                "single-trade caps, a rolling twenty-four-hour ring buffer immune to midnight double-spend, "
                "HSK Swap V3 T-wap slippage with actual balance-delta checks, and a high-water-mark drawdown breaker."
            ),
        },
        {
            "id": "beat3",
            "chapter": "03 · Live Dashboard",
            "tts": (
                "In our live web app connected directly to HashKey Chain RPCs, owners compile plain-English rules into exact set Policy calldata. "
                "Our quantitative engine computes EMA crossovers, RSI, and volatility sizing, committing every decision hash on-chain. "
                "Watch our adversarial simulator fire an oversize swap, an MEV sandwich, and a flash crash: "
                "every exploit reverts atomically and trips the breaker, while owner withdrawals stay one hundred percent unlocked."
            ),
        },
        {
            "id": "beat4",
            "chapter": "04 · Verified Proofs",
            "tts": b4_tts,
        },
        {
            "id": "beat5",
            "chapter": "05 · Open Source CTA",
            "tts": (
                "Aegis H-S-K is open-source MIT and live on HashKey Chain today. "
                "Try the dashboard and inspect every contract at the links on screen."
            ),
        },
    ]


async def synthesize_voice(beats: list[dict[str, str]], run_asr: bool = True) -> dict[str, Any]:
    """Synthesize FREE Edge TTS narration, audit via faster-whisper, mix subtle pad, and 2-pass loudnorm."""
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    results = []

    for b in beats:
        mp3 = AUDIO_DIR / f"{b['id']}.mp3"
        ok = False
        for attempt in range(6):
            try:
                comm = edge_tts.Communicate(b["tts"], VOICE, rate=VOICE_RATE)
                with open(mp3, "wb") as f:
                    async for chunk in comm.stream():
                        if chunk["type"] == "audio":
                            f.write(chunk["data"])
                if mp3.exists() and mp3.stat().st_size > 2000:
                    ok = True
                    break
            except Exception as exc:
                print(f"  [tts retry {attempt + 1}] {b['id']}: {exc}")
                await asyncio.sleep(1.8 + attempt)
        if not ok:
            raise RuntimeError(f"Edge TTS failed on {b['id']}")
        dur = probe_duration(mp3)
        results.append({**b, "mp3": str(mp3), "duration": round(dur, 3), "asr": ""})
        print(f"  [tts] {b['id']}: {dur:.3f}s")
        await asyncio.sleep(0.4)

    if run_asr:
        try:
            from faster_whisper import WhisperModel

            model = WhisperModel("tiny.en", device="cpu", compute_type="int8")
            for r in results:
                pcm = subprocess.check_output(
                    ["ffmpeg", "-v", "error", "-i", r["mp3"], "-ar", "16000", "-ac", "1", "-f", "f32le", "-"]
                )
                audio = np.frombuffer(pcm, dtype=np.float32)
                segs, _ = model.transcribe(audio, language="en")
                r["asr"] = " ".join(s.text.strip() for s in segs)
                print(f"  [asr] {r['id']}: {r['asr']}")
        except Exception as exc:
            print(f"  [asr warn] Skipped ASR check: {exc}")

    # Build exact 30fps-snapped scene timeline
    cur = 0.0
    scenes = []
    for i, r in enumerate(results):
        s_start = cur
        pre_pad = 0.25 if i == 0 else 0.30
        post_pad = 1.25 if i == len(results) - 1 else 0.45
        speech_start = round(s_start + pre_pad, 3)
        speech_end = round(speech_start + r["duration"], 3)
        s_end = round(speech_end + post_pad, 3)
        scenes.append(
            {
                "id": r["id"],
                "chapter": r["chapter"],
                "scene_start": round(s_start, 3),
                "speech_start": speech_start,
                "speech_end": speech_end,
                "scene_end": s_end,
                "speech_dur": r["duration"],
                "tts": r["tts"],
                "asr": r["asr"],
                "mp3": r["mp3"],
            }
        )
        cur = s_end

    total_frames = int(round(cur * FPS))
    total_dur = round(total_frames / FPS, 6)
    scenes[-1]["scene_end"] = total_dur

    print(f"[audio] Timeline total: {total_dur:.3f}s ({total_frames} frames @ {FPS}fps)")
    for sc in scenes:
        print(f"  {sc['id']} ({sc['chapter']}): [{sc['scene_start']:.2f}s -> {sc['scene_end']:.2f}s]")

    # Synthesize subtle institutional cyber-ambient harmonic pad (A minor / Fmaj9 / Csus2 / Gsus4)
    pad_wav = AUDIO_DIR / "ambient_pad.wav"
    sr = 48000
    n = int(round(total_dur * sr))
    t = np.linspace(0.0, total_dur, n, endpoint=False, dtype=np.float64)
    chords = [
        [55.00, 110.00, 164.81, 220.00, 329.63],  # A2 open fifth + E4 (Institutional gravity)
        [65.41, 130.81, 196.00, 246.94, 329.63],  # Cmaj7 (Architecture precision)
        [73.42, 110.00, 164.81, 220.00, 293.66],  # Dsus2 (Live demo motion)
        [87.31, 130.81, 196.00, 261.63, 329.63],  # Fmaj9 (Verified proof)
        [55.00, 110.00, 164.81, 246.94, 329.63],  # Am9 resolve (CTA)
    ]
    seg = total_dur / len(chords)
    left = np.zeros(n, dtype=np.float64)
    right = np.zeros(n, dtype=np.float64)
    for idx, freqs in enumerate(chords):
        c0 = idx * seg
        c1 = (idx + 1) * seg
        fade = 1.6
        env = np.clip((t - (c0 - fade * 0.5)) / fade, 0.0, 1.0) * np.clip(((c1 + fade * 0.5) - t) / fade, 0.0, 1.0)
        env = env * env * (3.0 - 2.0 * env)
        for j, freq in enumerate(freqs):
            amp = 0.22 / (j + 1.0)
            det = 0.0020 * (1 if j % 2 == 0 else -1)
            lfo = 1.0 + 0.11 * np.sin(2.0 * math.pi * (0.15 + 0.03 * j) * t + j)
            left += env * amp * lfo * np.sin(2.0 * math.pi * freq * (1.0 + det) * t + j * 0.6)
            right += env * amp * lfo * np.sin(2.0 * math.pi * freq * (1.0 - det) * t + j * 1.1)

    master_env = np.clip(t / 1.2, 0.0, 1.0) * np.clip((total_dur - t) / 1.8, 0.0, 1.0)
    peak = max(float(np.max(np.abs(left))), float(np.max(np.abs(right))), 1e-6)
    gain = 0.038 / peak
    stereo = np.stack([np.clip(left * gain * master_env, -0.95, 0.95), np.clip(right * gain * master_env, -0.95, 0.95)], axis=1)
    with wave.open(str(pad_wav), "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        wf.writeframes((stereo * 32767.0).astype(np.int16).tobytes())

    # Mix voice tracks at exact millisecond delays + subtle ambient pad
    raw_mix = AUDIO_DIR / "raw_mix.wav"
    inputs = ["-i", str(pad_wav)]
    filters = ["[0:a]aresample=48000,aformat=channel_layouts=stereo[bg]"]
    mix_labels = ["[bg]"]
    for i, sc in enumerate(scenes):
        inputs += ["-i", sc["mp3"]]
        delay_ms = int(round(sc["speech_start"] * 1000))
        lbl = f"[v{i + 1}]"
        filters.append(f"[{i + 1}:a]aresample=48000,highpass=f=75,aformat=channel_layouts=stereo,adelay={delay_ms}|{delay_ms}{lbl}")
        mix_labels.append(lbl)
    filters.append(
        f"{''.join(mix_labels)}amix=inputs={len(mix_labels)}:duration=first:dropout_transition=0:normalize=0,"
        f"apad=whole_dur={total_dur:.6f},atrim=0:{total_dur:.6f}[out]"
    )
    subprocess.check_call(
        ["ffmpeg", "-y", "-v", "error", *inputs, "-filter_complex", ";".join(filters), "-map", "[out]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", str(raw_mix)]
    )

    # 2-pass linear loudnorm to -14.0 LUFS, TP -1.5 dBFS
    p1 = subprocess.run(
        ["ffmpeg", "-i", str(raw_mix), "-af", "loudnorm=I=-14:TP=-1.5:LRA=7:print_format=json", "-f", "null", "-"],
        capture_output=True,
        text=True,
        check=False,
    )
    m = re.search(r"\{[^{}]*\"input_i\"[^{}]*\}", p1.stderr, re.S)
    if not m:
        raise RuntimeError(f"loudnorm pass 1 failed:\n{p1.stderr[-800:]}")
    stats = json.loads(m.group(0))

    master_wav = AUDIO_DIR / "master_audio.wav"
    ln_filter = (
        f"loudnorm=I=-14:TP=-1.5:LRA=7:linear=true:"
        f"measured_I={stats['input_i']}:measured_LRA={stats['input_lra']}:"
        f"measured_TP={stats['input_tp']}:measured_thresh={stats['input_thresh']}:"
        f"offset={stats['target_offset']},apad=whole_dur={total_dur:.6f},atrim=0:{total_dur:.6f}"
    )
    subprocess.check_call(
        ["ffmpeg", "-y", "-v", "error", "-i", str(raw_mix), "-af", ln_filter, "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", str(master_wav)]
    )

    timeline = {
        "fps": FPS,
        "total_frames": total_frames,
        "total_duration": total_dur,
        "master_wav": str(master_wav),
        "scenes": scenes,
    }
    (AUDIO_DIR / "timeline.json").write_text(json.dumps(timeline, indent=2), encoding="utf-8")
    return timeline


def to_data_uri(path: Path) -> str:
    return "data:image/png;base64," + base64.b64encode(path.read_bytes()).decode("ascii")


def build_stage_html(dep: dict[str, Any], timeline: dict[str, Any], captures: dict[str, Path]) -> Path:
    """Generate dynamic 1920x1080 HTML broadcast stage driven by timeline.json + live deployments.json."""
    scenes = timeline["scenes"]
    s1, s2, s3, s4, s5 = scenes
    live = dep["live_deployed"]
    t_c = dep["testnet"]["contracts"]
    t_p = dep["testnet"]["predicted"]
    m_c = dep["mainnet"]["contracts"]
    txs = dep["testnet"]["proofTransactions"]

    vault_disp = t_c.get("AegisTradingVault") or t_p.get("AegisTradingVault")
    router_disp = t_c.get("MockHskSwapRouter") or t_p.get("MockHskSwapRouter")
    usdt_disp = t_c.get("MockUSDT") or t_p.get("MockUSDT")
    whsk_disp = t_c.get("MockWHSK") or t_p.get("MockWHSK")
    m_router = m_c.get("HSKSwapV3Router", "0x1f3858C46F8F6fE76260b8208995D228C5cddc64")
    m_pool = m_c.get("WHSK_USDT_Pool_500bps", "0xEB33d6666dd2359cB1BF6Ea6D72286Cc1b4a778A")

    top_badge = "LIVE · HSK TESTNET 133" if live else "HSK MAINNET 177 + TESTNET 133"
    hero_eyebrow = (
        f"DEPLOYED ON HASHKEY TESTNET 133 · VAULT {short_hex(vault_disp, 8, 6)}"
        if live
        else "HASHKEY CHAIN (133 & 177) · TRACK 1: AI AGENT TRADING"
    )

    # Dynamic Scene 4 proof rows (shows real TX hashes when live-deployed, or verified Mainnet 177 + Fork proofs before broadcast)
    if live and txs:
        proof_rows = [
            {
                "tag": "VAULT · 133",
                "action": "AegisTradingVault (7 Atomic Risk Rails)",
                "detail": str(vault_disp),
                "badge": "LIVE CONTRACT",
                "tone": "em",
            },
        ]
        # Pick the 5 highest-signal explorer proof TXs (Deploy Vault, Deploy Router, Guarded Swap, Breaker Trip, Owner Withdrawal)
        preferred = [
            tx for tx in txs
            if any(k in tx.get("label", "") for k in ("Deploy AegisTradingVault", "Deploy MockHskSwapRouter", "executeGuardedSwap", "Breaker Tripped", "Withdrawal"))
        ]
        chosen = (preferred if len(preferred) >= 5 else txs)[:5]
        for idx, tx in enumerate(chosen, 1):
            txh = tx.get("txHash") or tx.get("hash") or ""
            blk = f"#{tx['block']}" if tx.get("block") else f"TX #{idx} · 133"
            lbl = tx.get("label", f"Proof TX #{idx}")
            tone = "am" if ("Breaker" in lbl or "Withdrawal" in lbl) else ("cy" if "Swap" in lbl else "em")
            proof_rows.append(
                {
                    "tag": blk,
                    "action": lbl,
                    "detail": f"tx: {txh}",
                    "badge": "CONFIRMED ✓",
                    "tone": tone,
                }
            )
    else:
        proof_rows = [
            {
                "tag": "MAINNET 177",
                "action": "HSKSwap V3 Router (0x414bf389)",
                "detail": m_router,
                "badge": "VERIFIED LIVE",
                "tone": "em",
            },
            {
                "tag": "MAINNET 177",
                "action": "WHSK / USDT 0.05% Pool slot0()",
                "detail": m_pool,
                "badge": "LIVE TWAP",
                "tone": "em",
            },
            {
                "tag": "TESTNET 133",
                "action": "AegisTradingVault (7 Risk Rails)",
                "detail": f"{vault_disp} (fork-verified)",
                "badge": "FORK PASS",
                "tone": "cy",
            },
            {
                "tag": "TESTNET 133",
                "action": "MockHskSwapRouter (Quoter + DEX)",
                "detail": router_disp,
                "badge": "7.58M GAS",
                "tone": "cy",
            },
            {
                "tag": "TESTNET 133",
                "action": "DeployAegis.s.sol Crash + Withdraw",
                "detail": "Swap $500 -> Breaker Trip -> Owner Withdraw $100 OK",
                "badge": "100% PASS",
                "tone": "am",
            },
        ]

    proof_rows_html = "\n".join(
        f"""
        <div class="tx-row" id="txRow{i}">
          <div class="tx-net">{html.escape(r['tag'])}</div>
          <div>
            <div class="tx-act">{html.escape(r['action'])}</div>
            <div class="tx-hash">{html.escape(r['detail'])}</div>
          </div>
          <div class="tx-badge {r['tone']}">{html.escape(r['badge'])}</div>
        </div>
        """
        for i, r in enumerate(proof_rows, 1)
    )

    # Build evenly timed single-line captions synchronized to each scene's real speech window
    def split_captions(sc: dict[str, Any], lines: list[str]) -> list[list[Any]]:
        t0, t1 = sc["scene_start"], sc["scene_end"]
        span = t1 - t0
        weights = [max(len(re.sub(r"<[^>]+>", "", ln)), 15) for ln in lines]
        wsum = sum(weights)
        out = []
        acc = t0
        for idx, (ln, w) in enumerate(zip(lines, weights)):
            nxt = t1 if idx == len(lines) - 1 else round(acc + span * (w / wsum), 3)
            out.append([round(acc, 3), nxt, ln])
            acc = nxt
        return out

    captions = (
        split_captions(
            s1,
            [
                'Handing a raw private key to an <span class="rd">AI trading bot</span> is one hallucination away from total wallet drain.',
                'Meet <span class="cy">AegisHSK</span>: non-custodial <span class="am">7-rail EVM risk vault</span> for AI agents on HashKey Chain.',
            ],
        )
        + split_captions(
            s2,
            [
                '<span class="cy">AegisTradingVault</span> strictly separates owner custody from AI execution inside one atomic Solidity vault.',
                'Rails 1–3: instant <span class="am">kill-switch</span> (withdrawals stay unlocked), <span class="cy">dead-man switch</span> &amp; strict allowlists.',
                'Rails 4–5: per-trade notional cap + <span class="em">O(24) rolling ring buffer</span> immune to UTC midnight double-spend.',
                'Rails 6–7: <span class="cy">HSKSwap V3 TWAP</span> balance-delta slippage guard &amp; <span class="am">high-water-mark drawdown breaker</span>.',
            ],
        )
        + split_captions(
            s3,
            [
                'Live web app connected to <span class="cy">HashKey Chain RPCs</span> compiles plain-English rules into <span class="am">setPolicy()</span> calldata.',
                'Deterministic AI engine computes <span class="cy">EMA-9/21</span>, <span class="cy">RSI-14</span> &amp; vol sizing with on-chain <span class="em">signalHash</span> audit proofs.',
                'Adversarial simulator fires oversize swaps, MEV sandwiches &amp; a <span class="rd">-25% flash crash</span> — every exploit reverts atomically.',
                'Circuit breaker latches against the rogue AI while <span class="em">owner withdrawals remain 100% unlocked</span>.',
            ],
        )
        + split_captions(
            s4,
            [
                '<span class="em">30 / 30 Foundry tests PASS</span> (including <span class="cy">4,000 property fuzz runs</span>) + <span class="em">12 / 12 AI agent tests PASS</span>.',
                (
                    f'Live on <span class="em">HashKey Testnet 133</span> ({short_hex(vault_disp, 8, 6)}) with confirmed explorer proof transactions.'
                    if live
                    else 'Verified live against <span class="cy">Mainnet 177 HSKSwap V3</span> (<span class="am">0xEB33...778A</span>) &amp; Testnet 133 fork sims.'
                ),
            ],
        )
        + split_captions(
            s5,
            [
                '<span class="cy">AegisHSK</span> is 100% MIT open-source — try the live dashboard &amp; audit every contract today.',
            ],
        )
    )

    stage_cfg = {
        "total": timeline["total_duration"],
        "boundaries": [s1["scene_start"], s2["scene_start"], s3["scene_start"], s4["scene_start"], s5["scene_start"]],
        "captions": captions,
        "proofCount": len(proof_rows),
        "live": live,
    }

    cta_net_label = (
        f"Live Testnet 133 Vault · {short_hex(vault_disp, 10, 8)}"
        if live
        else f"Mainnet 177 HSKSwap V3 Pool · {short_hex(m_pool, 10, 8)}"
    )
    cta_net_url = (
        f"testnet-explorer.hskchain.net/address/{vault_disp}"
        if live
        else f"hashkey.blockscout.com/address/{m_pool}"
    )

    html_doc = f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=1920, initial-scale=1.0" />
<title>AegisHSK 90s Broadcast Demo</title>
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800;900&family=JetBrains+Mono:wght@400;500;600;700&display=swap" rel="stylesheet" />
<style>
  :root {{
    --bg: #050914;
    --card: rgba(12, 20, 38, 0.90);
    --card2: rgba(16, 26, 48, 0.94);
    --border: rgba(56, 189, 248, 0.24);
    --cyan: #38bdf8;
    --cyan-dim: rgba(56, 189, 248, 0.14);
    --emerald: #34d399;
    --emerald-dim: rgba(16, 185, 129, 0.16);
    --amber: #fbbf24;
    --amber-dim: rgba(251, 191, 36, 0.16);
    --red: #fb7185;
    --red-dim: rgba(244, 63, 94, 0.18);
    --text: #eef4ff;
    --muted: #93a7c8;
    --sans: 'Inter', 'Segoe UI', system-ui, sans-serif;
    --mono: 'JetBrains Mono', 'Cascadia Code', Consolas, monospace;
  }}
  * {{ box-sizing: border-box; margin: 0; padding: 0; }}
  html, body {{
    width: 1920px; height: 1080px; overflow: hidden;
    background: var(--bg); color: var(--text); font-family: var(--sans);
    -webkit-font-smoothing: antialiased;
  }}
  #bg-canvas {{
    position: absolute; inset: 0;
    background:
      radial-gradient(1080px 600px at 12% 8%, rgba(56, 189, 248, 0.20), transparent 62%),
      radial-gradient(960px 560px at 88% 12%, rgba(251, 191, 36, 0.13), transparent 60%),
      radial-gradient(900px 500px at 50% 100%, rgba(16, 185, 129, 0.11), transparent 65%),
      linear-gradient(180deg, #060b18 0%, #040711 100%);
  }}
  #bg-grid {{
    position: absolute; inset: 0;
    background-image:
      linear-gradient(rgba(56, 189, 248, 0.032) 1px, transparent 1px),
      linear-gradient(90deg, rgba(56, 189, 248, 0.032) 1px, transparent 1px);
    background-size: 64px 64px;
  }}

  /* Top Chrome */
  .top-bar {{
    position: absolute; top: 0; left: 0; right: 0; height: 62px; padding: 0 40px;
    display: flex; align-items: center; justify-content: space-between;
    background: rgba(5, 9, 20, 0.88); border-bottom: 1px solid rgba(56, 189, 248, 0.20); z-index: 40;
  }}
  .brand-lockup {{ display: flex; align-items: center; gap: 12px; }}
  .shield-mark {{
    width: 36px; height: 36px; border-radius: 10px;
    background: linear-gradient(135deg, rgba(56,189,248,0.28), rgba(251,191,36,0.20));
    border: 1.5px solid var(--cyan); display: flex; align-items: center; justify-content: center;
    font-family: var(--mono); font-weight: 800; font-size: 14px; color: #fff;
    box-shadow: 0 0 18px rgba(56,189,248,0.32);
  }}
  .brand-name {{ font-size: 20px; font-weight: 800; letter-spacing: -0.02em; color: #fff; }}
  .brand-tag {{
    font-family: var(--mono); font-size: 11.5px; font-weight: 700; color: var(--amber);
    background: var(--amber-dim); border: 1px solid rgba(251,191,36,0.38);
    padding: 3px 10px; border-radius: 999px;
  }}
  .chapter-pills {{ display: flex; align-items: center; gap: 7px; }}
  .ch-pill {{
    font-size: 12.5px; font-weight: 600; padding: 6px 13px; border-radius: 999px;
    color: var(--muted); background: rgba(12, 20, 38, 0.78); border: 1px solid rgba(255,255,255,0.08);
  }}
  .ch-pill.active {{
    color: #040812; background: linear-gradient(90deg, #7dd3fc, #38bdf8);
    border-color: #7dd3fc; box-shadow: 0 0 18px rgba(56,189,248,0.40); font-weight: 700;
  }}
  .ch-pill.done {{
    color: var(--emerald); border-color: rgba(52,211,153,0.42); background: var(--emerald-dim);
  }}
  .live-badge {{
    display: flex; align-items: center; gap: 8px; font-family: var(--mono); font-size: 12px; font-weight: 700;
    color: var(--emerald); background: var(--emerald-dim); border: 1px solid rgba(52,211,153,0.45);
    padding: 5px 13px; border-radius: 999px;
  }}
  .pulse-dot {{ width: 8px; height: 8px; border-radius: 50%; background: var(--emerald); box-shadow: 0 0 10px var(--emerald); }}
  .progress-track {{ position: absolute; left: 0; right: 0; bottom: -1px; height: 3px; background: rgba(255,255,255,0.06); }}
  .progress-fill {{ height: 100%; width: 0%; background: linear-gradient(90deg, var(--cyan), var(--amber), var(--emerald)); }}

  /* Stage */
  .stage {{ position: absolute; top: 62px; left: 0; right: 0; bottom: 82px; padding: 26px 42px 18px 42px; overflow: hidden; }}
  .scene {{ position: absolute; inset: 26px 42px 18px 42px; opacity: 0; pointer-events: none; }}

  /* Browser Mockup */
  .browser-frame {{
    background: #0b111e; border-radius: 16px; border: 1.5px solid rgba(56,189,248,0.38);
    box-shadow: 0 24px 68px rgba(0,0,0,0.68); overflow: hidden; display: flex; flex-direction: column; position: relative;
    align-self: center; width: 100%; aspect-ratio: 1440 / 912; max-height: 100%;
  }}
  .browser-bar {{
    height: 38px; background: #0c1428; border-bottom: 1px solid rgba(255,255,255,0.08);
    padding: 0 14px; display: flex; align-items: center; gap: 10px; flex-shrink: 0;
  }}
  .mac-dots {{ display: flex; gap: 6px; }}
  .mac-dots span {{ width: 10px; height: 10px; border-radius: 50%; }}
  .mac-dots .d1 {{ background: #ef4444; }} .mac-dots .d2 {{ background: #f59e0b; }} .mac-dots .d3 {{ background: #10b981; }}
  .url-pill {{
    flex: 1; background: rgba(5,9,20,0.88); border: 1px solid rgba(255,255,255,0.09); border-radius: 7px;
    padding: 4px 12px; font-family: var(--mono); font-size: 12px; color: #c7d9f3;
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }}
  .url-tag {{
    font-family: var(--mono); font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 6px;
    background: var(--cyan-dim); color: var(--cyan); border: 1px solid rgba(56,189,248,0.45);
  }}
  .url-tag.red {{ background: var(--red-dim); color: var(--red); border-color: rgba(251,113,133,0.5); }}
  .url-tag.green {{ background: var(--emerald-dim); color: var(--emerald); border-color: rgba(52,211,153,0.5); }}
  .browser-viewport {{ position: relative; flex: 1; overflow: hidden; background: #0b111e; }}
  .browser-viewport img {{
    position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; object-position: center center;
    transform-origin: center center;
  }}
  .callout-pill {{
    position: absolute; right: 16px; bottom: 16px; z-index: 12;
    padding: 8px 15px; border-radius: 10px; font-family: var(--mono); font-size: 13px; font-weight: 700;
    background: rgba(5,9,20,0.94); border: 1.5px solid var(--cyan); color: var(--cyan);
    box-shadow: 0 10px 28px rgba(0,0,0,0.72);
  }}
  .callout-pill.green {{ border-color: var(--emerald); color: var(--emerald); }}
  .callout-pill.red {{ border-color: var(--red); color: var(--red); }}
  .callout-pill.amber {{ border-color: var(--amber); color: var(--amber); }}

  /* Scene 1: Hook & Problem */
  .s1-grid {{ display: grid; grid-template-columns: 660px 1fr; gap: 30px; height: 100%; align-items: stretch; }}
  .s1-left {{ display: flex; flex-direction: column; justify-content: center; gap: 18px; }}
  .eyebrow {{
    display: inline-flex; align-items: center; gap: 8px; align-self: flex-start;
    font-family: var(--mono); font-size: 12px; font-weight: 700; letter-spacing: 0.04em;
    color: var(--cyan); background: var(--cyan-dim); border: 1px solid rgba(56,189,248,0.44);
    padding: 7px 14px; border-radius: 999px;
  }}
  .hero-title {{ font-size: 58px; font-weight: 900; line-height: 1.04; letter-spacing: -0.035em; color: #fff; }}
  .hero-title .grad {{
    background: linear-gradient(90deg, #7dd3fc, #38bdf8, #fbbf24);
    -webkit-background-clip: text; -webkit-text-fill-color: transparent;
  }}
  .hero-sub {{ font-size: 20px; line-height: 1.48; color: #c3d5f0; }}
  .compare-box {{
    display: grid; grid-template-columns: 1fr 30px 1fr; align-items: center; gap: 10px;
    background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 16px 18px;
  }}
  .cmp h4 {{ font-family: var(--mono); font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.07em; margin-bottom: 5px; }}
  .cmp.bad h4 {{ color: var(--red); }} .cmp.good h4 {{ color: var(--emerald); }}
  .cmp p {{ font-size: 14.5px; color: #dce8fa; line-height: 1.38; font-weight: 500; }}
  .cmp-arrow {{ text-align: center; font-size: 22px; font-weight: 800; color: var(--amber); }}
  .kpi-row {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 13px; }}
  .kpi-card {{ background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 15px 16px; }}
  .kpi-lbl {{ font-family: var(--mono); font-size: 11px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }}
  .kpi-val {{ font-family: var(--mono); font-size: 25px; font-weight: 800; margin-top: 5px; color: var(--cyan); }}
  .kpi-val.em {{ color: var(--emerald); }} .kpi-val.am {{ color: var(--amber); }}
  .kpi-note {{ font-size: 12px; color: #9db2d2; margin-top: 2px; }}
  .ticker-strip {{
    display: flex; align-items: center; justify-content: space-between;
    background: linear-gradient(90deg, rgba(56,189,248,0.16), rgba(16,185,129,0.14));
    border: 1px solid rgba(56,189,248,0.42); border-radius: 12px; padding: 12px 18px; font-family: var(--mono);
  }}
  .ticker-lbl {{ font-size: 12.5px; color: #c7dff9; font-weight: 600; }}
  .ticker-num {{ font-size: 20px; font-weight: 800; color: var(--emerald); }}

  /* Scene 2: 7 EVM Risk Rails */
  .s2-wrap {{ display: grid; grid-template-columns: 790px 1fr; gap: 28px; height: 100%; align-items: stretch; }}
  .sec-head {{ font-size: 38px; font-weight: 800; letter-spacing: -0.025em; line-height: 1.12; margin-bottom: 10px; }}
  .sec-head span {{ color: var(--cyan); }}
  .rails-list {{ display: flex; flex-direction: column; gap: 9px; flex: 1; justify-content: space-between; }}
  .rail-item {{
    display: grid; grid-template-columns: 40px 1fr auto; align-items: center; gap: 14px;
    background: var(--card); border: 1.5px solid rgba(56,189,248,0.18); border-radius: 13px; padding: 11px 16px;
  }}
  .rail-item.lit {{
    border-color: var(--cyan); background: rgba(16, 31, 58, 0.96);
    box-shadow: 0 0 24px rgba(56,189,248,0.24);
  }}
  .rail-num {{
    width: 34px; height: 34px; border-radius: 9px; background: var(--cyan-dim); border: 1px solid rgba(56,189,248,0.45);
    display: flex; align-items: center; justify-content: center; font-family: var(--mono); font-weight: 800; color: var(--cyan); font-size: 14px;
  }}
  .rail-item.lit .rail-num {{ background: var(--cyan); color: #040812; }}
  .rail-title {{ font-size: 15.5px; font-weight: 700; color: #fff; }}
  .rail-desc {{ font-size: 13px; color: #a7bcde; margin-top: 2px; }}
  .rail-err {{
    font-family: var(--mono); font-size: 11.5px; font-weight: 700; color: var(--amber);
    background: var(--amber-dim); border: 1px solid rgba(251,191,36,0.35); padding: 4px 10px; border-radius: 8px; white-space: nowrap;
  }}
  .arch-right {{ display: flex; flex-direction: column; gap: 16px; justify-content: space-between; }}
  .arch-card {{ background: var(--card2); border: 1.5px solid rgba(56,189,248,0.26); border-radius: 16px; padding: 20px 22px; }}
  .arch-card h3 {{ font-family: var(--mono); font-size: 14px; color: var(--cyan); text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 12px; }}
  .flow-box {{ display: flex; flex-direction: column; gap: 10px; }}
  .flow-node {{
    background: rgba(7,13,28,0.92); border: 1px solid rgba(255,255,255,0.10); border-radius: 11px; padding: 12px 15px;
    display: flex; justify-content: space-between; align-items: center;
  }}
  .flow-node.hi {{ border-color: var(--emerald); background: rgba(16,185,129,0.10); }}
  .flow-node.am {{ border-color: var(--amber); background: rgba(251,191,36,0.08); }}
  .fn-name {{ font-weight: 700; font-size: 15px; color: #fff; }}
  .fn-sub {{ font-family: var(--mono); font-size: 12px; color: var(--muted); margin-top: 2px; }}
  .fn-tag {{ font-family: var(--mono); font-size: 11.5px; font-weight: 700; color: var(--emerald); }}
  .flow-arrow {{ text-align: center; font-family: var(--mono); font-size: 12px; color: var(--cyan); font-weight: 700; }}
  .code-box {{
    background: #060b18; border: 1px solid rgba(56,189,248,0.30); border-radius: 13px; padding: 15px 18px;
    font-family: var(--mono); font-size: 13px; line-height: 1.55; color: #cbe0ff;
  }}
  .code-box .kw {{ color: #fbbf24; }} .code-box .fn {{ color: #38bdf8; }} .code-box .em {{ color: #34d399; }} .code-box .cm {{ color: #6e86ad; }}

  /* Scene 3: Live Dashboard Walkthrough */
  .s3-grid {{ display: grid; grid-template-columns: 560px 1fr; gap: 28px; height: 100%; align-items: stretch; }}
  .s3-left {{ display: flex; flex-direction: column; justify-content: space-between; gap: 14px; }}
  .step-card {{
    background: var(--card); border: 1.5px solid rgba(56,189,248,0.20); border-radius: 14px; padding: 16px 18px;
  }}
  .step-card.lit-cy {{ border-color: var(--cyan); box-shadow: 0 0 24px rgba(56,189,248,0.22); }}
  .step-card.lit-rd {{ border-color: var(--red); box-shadow: 0 0 24px rgba(244,63,94,0.26); }}
  .step-card.lit-em {{ border-color: var(--emerald); box-shadow: 0 0 24px rgba(16,185,129,0.24); }}
  .step-top {{ display: flex; justify-content: space-between; align-items: center; margin-bottom: 7px; }}
  .step-name {{ font-size: 17px; font-weight: 800; color: #fff; }}
  .step-pill {{ font-family: var(--mono); font-size: 11px; font-weight: 700; padding: 3px 9px; border-radius: 999px; background: var(--cyan-dim); color: var(--cyan); }}
  .step-pill.rd {{ background: var(--red-dim); color: var(--red); }}
  .step-pill.em {{ background: var(--emerald-dim); color: var(--emerald); }}
  .step-body {{ font-size: 14px; line-height: 1.44; color: #b9cde9; }}
  .step-body code {{ font-family: var(--mono); font-size: 12.5px; color: var(--amber); background: rgba(255,255,255,0.07); padding: 1px 6px; border-radius: 4px; }}

  /* Scene 4: Verification Proofs + Telemetry */
  .s4-grid {{ display: grid; grid-template-columns: 910px 1fr; gap: 28px; height: 100%; align-items: stretch; }}
  .s4-left {{ display: flex; flex-direction: column; gap: 14px; }}
  .tx-table {{
    background: var(--card); border: 1.5px solid var(--border); border-radius: 16px; overflow: hidden; flex: 1; display: flex; flex-direction: column;
  }}
  .tx-head {{
    display: grid; grid-template-columns: 150px 1fr 150px; padding: 13px 20px;
    background: rgba(56,189,248,0.12); border-bottom: 1px solid var(--border);
    font-family: var(--mono); font-size: 12px; font-weight: 700; color: var(--cyan); text-transform: uppercase;
  }}
  .tx-row {{
    display: grid; grid-template-columns: 150px 1fr 150px; padding: 14px 20px; align-items: center;
    border-bottom: 1px solid rgba(255,255,255,0.06); flex: 1;
  }}
  .tx-row:last-child {{ border-bottom: none; }}
  .tx-row.active {{ background: linear-gradient(90deg, rgba(56,189,248,0.18), rgba(16,185,129,0.08)); box-shadow: inset 4px 0 0 var(--cyan); }}
  .tx-net {{ font-family: var(--mono); font-size: 13px; font-weight: 700; color: var(--amber); }}
  .tx-act {{ font-size: 15px; font-weight: 700; color: #fff; }}
  .tx-hash {{ font-family: var(--mono); font-size: 12px; color: #9ab5d8; margin-top: 2px; }}
  .tx-badge {{
    justify-self: end; font-family: var(--mono); font-size: 11.5px; font-weight: 700; padding: 5px 11px; border-radius: 999px; white-space: nowrap;
  }}
  .tx-badge.em {{ background: var(--emerald-dim); color: var(--emerald); border: 1px solid rgba(52,211,153,0.45); }}
  .tx-badge.cy {{ background: var(--cyan-dim); color: var(--cyan); border: 1px solid rgba(56,189,248,0.45); }}
  .tx-badge.am {{ background: var(--amber-dim); color: var(--amber); border: 1px solid rgba(251,191,36,0.45); }}

  .term-box {{
    background: #050a14; border: 1.5px solid rgba(52,211,153,0.38); border-radius: 16px;
    display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 20px 55px rgba(0,0,0,0.6);
  }}
  .term-head {{
    height: 38px; padding: 0 16px; background: #0b1324; border-bottom: 1px solid rgba(255,255,255,0.08);
    display: flex; align-items: center; justify-content: space-between; font-family: var(--mono); font-size: 12px; color: var(--muted);
  }}
  .term-body {{ flex: 1; padding: 16px 18px; font-family: var(--mono); font-size: 12.5px; line-height: 1.62; overflow: hidden; }}
  .term-cmd {{ color: var(--cyan); font-weight: 700; margin-bottom: 8px; }}
  .t-line {{ color: #d1e2fa; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
  .t-pass {{ color: var(--emerald); font-weight: 700; }}
  .t-ok {{ color: var(--amber); font-weight: 700; display: inline-block; margin-top: 4px; }}
  .term-foot {{
    padding: 14px 18px; background: rgba(16,185,129,0.12); border-top: 1px solid rgba(52,211,153,0.32);
    display: flex; align-items: center; justify-content: space-between;
  }}
  .pass-big {{ font-family: var(--mono); font-size: 20px; font-weight: 800; color: var(--emerald); }}
  .pass-sub {{ font-size: 12.5px; color: #b7d8cb; margin-top: 2px; }}

  /* Scene 5: CTA */
  .s5-wrap {{
    height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 22px; text-align: center;
  }}
  .cta-logo-row {{ display: flex; align-items: center; gap: 18px; }}
  .cta-icon {{
    width: 68px; height: 68px; border-radius: 18px;
    background: linear-gradient(135deg, rgba(56,189,248,0.28), rgba(251,191,36,0.22));
    border: 2px solid var(--cyan); display: flex; align-items: center; justify-content: center;
    font-family: var(--mono); font-size: 26px; font-weight: 900; color: #fff; box-shadow: 0 0 36px rgba(56,189,248,0.35);
  }}
  .cta-title {{ font-size: 64px; font-weight: 900; letter-spacing: -0.035em; color: #fff; }}
  .cta-sub {{ font-size: 24px; color: #c7d9f3; max-width: 1180px; }}
  .cta-chips {{ display: flex; flex-wrap: wrap; gap: 12px; justify-content: center; }}
  .cta-chip {{
    font-family: var(--mono); font-size: 14px; font-weight: 700; padding: 8px 18px; border-radius: 999px;
    background: var(--emerald-dim); color: var(--emerald); border: 1px solid rgba(52,211,153,0.45);
  }}
  .cta-chip.cy {{ background: var(--cyan-dim); color: var(--cyan); border-color: rgba(56,189,248,0.45); }}
  .cta-chip.am {{ background: var(--amber-dim); color: var(--amber); border-color: rgba(251,191,36,0.45); }}
  .cta-links {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 18px; width: 100%; max-width: 1580px; margin-top: 8px; }}
  .link-card {{
    background: var(--card2); border: 1.5px solid rgba(56,189,248,0.35); border-radius: 16px; padding: 20px 22px; text-align: left;
  }}
  .link-lbl {{ font-family: var(--mono); font-size: 12px; color: var(--amber); font-weight: 700; text-transform: uppercase; margin-bottom: 8px; }}
  .link-url {{ font-family: var(--mono); font-size: 15.5px; color: #fff; font-weight: 700; word-break: break-all; }}
  .cta-foot {{ font-family: var(--mono); font-size: 14px; color: var(--muted); margin-top: 6px; }}

  /* Bottom Subtitle Ribbon */
  .sub-bar {{
    position: absolute; left: 0; right: 0; bottom: 0; height: 82px; padding: 0 42px;
    display: flex; align-items: center; justify-content: center;
    background: linear-gradient(180deg, rgba(5,9,20,0.0), rgba(5,9,20,0.95) 35%); z-index: 45;
  }}
  .sub-pill {{
    background: rgba(9, 15, 30, 0.94); border: 1px solid rgba(56,189,248,0.32); border-radius: 12px;
    padding: 11px 26px; font-size: 21px; font-weight: 600; color: #eef4ff;
    white-space: nowrap; max-width: 1830px; overflow: hidden; text-overflow: ellipsis;
    box-shadow: 0 10px 30px rgba(0,0,0,0.55);
  }}
  .sub-pill .cy {{ color: #7dd3fc; font-weight: 700; }}
  .sub-pill .am {{ color: #fbbf24; font-weight: 700; }}
  .sub-pill .em {{ color: #34d399; font-weight: 700; }}
  .sub-pill .rd {{ color: #fb7185; font-weight: 700; }}
</style>
</head>
<body>
  <div id="bg-canvas"></div>
  <div id="bg-grid"></div>

  <!-- Top Broadcast Bar -->
  <div class="top-bar">
    <div class="brand-lockup">
      <div class="shield-mark">AE</div>
      <div class="brand-name">AegisHSK</div>
      <div class="brand-tag">HashKey Chain · Track 1</div>
    </div>
    <div class="chapter-pills">
      <div class="ch-pill active" id="ch1">01 · Hook &amp; Problem</div>
      <div class="ch-pill" id="ch2">02 · 7 EVM Risk Rails</div>
      <div class="ch-pill" id="ch3">03 · Live Dashboard</div>
      <div class="ch-pill" id="ch4">04 · Verified Proofs</div>
      <div class="ch-pill" id="ch5">05 · Links &amp; CTA</div>
    </div>
    <div class="live-badge"><span class="pulse-dot" id="liveDot"></span>{html.escape(top_badge)}</div>
    <div class="progress-track"><div class="progress-fill" id="progFill"></div></div>
  </div>

  <div class="stage">
    <!-- SCENE 1: HOOK & PROBLEM (Frame 0 bright immediately!) -->
    <div class="scene" id="scene1" style="opacity:1;">
      <div class="s1-grid">
        <div class="s1-left">
          <div class="eyebrow">● {html.escape(hero_eyebrow)}</div>
          <div class="hero-title">AegisHSK<br/><span class="grad">7-Rail AI Vault</span></div>
          <div class="hero-sub">
            Institutional EVM risk rails for autonomous AI trading agents on HashKey Chain.
            Even a hallucinating or prompt-injected AI signer <strong>cannot drain user funds</strong>.
          </div>
          <div class="compare-box">
            <div class="cmp bad">
              <h4>Raw AI Hot Wallet</h4>
              <p>One prompt injection, sandwich, or runaway loop drains 100% of capital in 1 block.</p>
            </div>
            <div class="cmp-arrow">→</div>
            <div class="cmp good">
              <h4>AegisTradingVault</h4>
              <p>7 atomic Solidity rails enforce caps, TWAP slippage &amp; drawdown — owner custody stays 100% unlocked.</p>
            </div>
          </div>
          <div class="kpi-row">
            <div class="kpi-card">
              <div class="kpi-lbl">Atomic Risk Rails</div>
              <div class="kpi-val">7 / 7</div>
              <div class="kpi-note">Enforced in 1 EVM tx</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-lbl">Foundry Fuzzing</div>
              <div class="kpi-val em">30 / 30</div>
              <div class="kpi-note">4,000 fuzz runs PASS</div>
            </div>
            <div class="kpi-card">
              <div class="kpi-lbl">AI Agent Suite</div>
              <div class="kpi-val am">12 / 12</div>
              <div class="kpi-note">Zero-dep Keccak + RPC</div>
            </div>
          </div>
          <div class="ticker-strip">
            <span class="ticker-lbl">NON-CUSTODIAL OWNER WITHDRAWAL AVAILABILITY</span>
            <span class="ticker-num" id="s1Ticker">100.00% UNLOCKED ✓</span>
          </div>
        </div>

        <div class="browser-frame">
          <div class="browser-bar">
            <div class="mac-dots"><span class="d1"></span><span class="d2"></span><span class="d3"></span></div>
            <div class="url-pill">{html.escape(LIVE_WEB_URL)}</div>
            <div class="url-tag green">LIVE HSK RPC</div>
          </div>
          <div class="browser-viewport">
            <img id="imgHero" src="{to_data_uri(captures['web_hero'])}" alt="AegisHSK Live Dashboard" />
            <div class="callout-pill green">✓ Live HashKey Testnet 133 + Mainnet 177 HSKSwap V3 Telemetry</div>
          </div>
        </div>
      </div>
    </div>

    <!-- SCENE 2: 7 ATOMIC EVM RISK RAILS + ARCHITECTURE -->
    <div class="scene" id="scene2">
      <div class="s2-wrap">
        <div style="display:flex;flex-direction:column;height:100%;">
          <div class="eyebrow" style="margin-bottom:10px;">AEGISTRADINGVAULT.SOL · ATOMIC SOLIDITY ENFORCEMENT</div>
          <div class="sec-head"><span>7 Atomic EVM Risk Rails</span> in Every Swap</div>
          <div class="rails-list">
            <div class="rail-item lit" id="rail1"><div class="rail-num">01</div><div><div class="rail-title">Instant Emergency Kill-Switch</div><div class="rail-desc">1-tx owner pause freezes AI while withdraw() &amp; emergencyWithdrawAll() stay unlocked.</div></div><div class="rail-err">VaultPaused()</div></div>
            <div class="rail-item" id="rail2"><div class="rail-num">02</div><div><div class="rail-title">Dead-Man Switch &amp; Trade Cooldown</div><div class="rail-desc">Enforces heartbeatTTL + minTradeInterval if off-chain monitoring goes silent.</div></div><div class="rail-err">HeartbeatExpired()</div></div>
            <div class="rail-item" id="rail3"><div class="rail-num">03</div><div><div class="rail-title">Router/Token Allowlist &amp; Hardcoded Recipient</div><div class="rail-desc">recipient: address(this) locked in exactInputSingle; residual approval cleared to 0.</div></div><div class="rail-err">RouterNotAllowed()</div></div>
            <div class="rail-item" id="rail4"><div class="rail-num">04</div><div><div class="rail-title">Per-Trade Notional Cap</div><div class="rail-desc">Quotes trade input in USDT on-chain and rejects oversize orders atomically.</div></div><div class="rail-err">TradeCapExceeded()</div></div>
            <div class="rail-item" id="rail5"><div class="rail-num">05</div><div><div class="rail-title">True Rolling 24h Ring-Buffer Cap</div><div class="rail-desc">Fixed O(24) hourly circular buffer — immune to UTC midnight double-spend exploits.</div></div><div class="rail-err">DailyVolumeCapExceeded()</div></div>
            <div class="rail-item" id="rail6"><div class="rail-num">06</div><div><div class="rail-title">HSKSwap V3 TWAP Slippage &amp; Balance-Delta Guard</div><div class="rail-desc">Enforces max(minAmountOut, policyMinOut) + real balanceAfter - balanceBefore delta.</div></div><div class="rail-err">SlippageExceeded()</div></div>
            <div class="rail-item" id="rail7"><div class="rail-num">07</div><div><div class="rail-title">High-Water-Mark Drawdown Circuit Breaker</div><div class="rail-desc">Proportional HWM scaling on owner withdrawals + permissionless breaker latching.</div></div><div class="rail-err">CircuitBreakerTripped()</div></div>
          </div>
        </div>

        <div class="arch-right">
          <div class="arch-card">
            <h3>Separation of Custody &amp; AI Execution</h3>
            <div class="flow-box">
              <div class="flow-node hi">
                <div><div class="fn-name">Owner Wallet (100% Custody)</div><div class="fn-sub">deposit · withdraw · setPolicy(0x63b348a6) · pause · resetBreaker</div></div>
                <div class="fn-tag">SOVEREIGN</div>
              </div>
              <div class="flow-arrow">↓ NL Policy Compiler → ABI RiskPolicy Struct</div>
              <div class="flow-node">
                <div><div class="fn-name">Deterministic Multi-Signal AI Signer</div><div class="fn-sub">EMA-9/21 · Wilder RSI-14 · Vol Sizing · keccak256 signalHash</div></div>
                <div class="fn-tag" style="color:var(--cyan);">EXECUTION ONLY</div>
              </div>
              <div class="flow-arrow">↓ executeGuardedSwap(params, signalHash)</div>
              <div class="flow-node am">
                <div><div class="fn-name">AegisTradingVault + HskSwapV3TwapQuoter</div><div class="fn-sub">observe() TWAP + slot0() · HSKSwap V3 Router (0x414bf389)</div></div>
                <div class="fn-tag" style="color:var(--amber);">7 ATOMIC RAILS</div>
              </div>
            </div>
          </div>

          <div class="code-box">
            <span class="cm">// HskSwapV3TwapQuoter + Balance-Delta Protection</span><br/>
            <span class="kw">uint256</span> policyMinOut = (refOut * (10_000 - policy.maxSlippageBps)) / 10_000;<br/>
            <span class="kw">uint256</span> floorOut = params.minAmountOut &gt; policyMinOut ? params.minAmountOut : policyMinOut;<br/>
            <span class="kw">uint256</span> delta = IERC20(tokenOut).<span class="fn">balanceOf</span>(<span class="kw">address</span>(this)) - balBefore;<br/>
            <span class="kw">if</span> (delta &lt; floorOut) <span class="kw">revert</span> <span class="em">SlippageExceeded</span>(delta, floorOut);
          </div>
        </div>
      </div>
    </div>

    <!-- SCENE 3: LIVE INTERACTIVE DASHBOARD + ADVERSARIAL SIMULATOR -->
    <div class="scene" id="scene3">
      <div class="s3-grid">
        <div class="s3-left">
          <div>
            <div class="eyebrow" style="margin-bottom:10px;">LIVE GITHUB PAGES WEB APP · ZERO BUILD STEP</div>
            <div class="sec-head" style="font-size:35px;">Interactive Policy, <span>AI Signals</span> &amp; Live Exploits</div>
          </div>

          <div class="step-card lit-cy" id="s3Card1">
            <div class="step-top"><div class="step-name">1. NL Policy → Solidity Calldata</div><span class="step-pill">0x63b348a6</span></div>
            <div class="step-body">Compiles plain English (<code>"cap trades at 200 USDT, max 3% drawdown, 50 bps slippage"</code>) directly into ABI-encoded <code>setPolicy()</code> calldata ready for MetaMask on HSK 133.</div>
          </div>

          <div class="step-card" id="s3Card2">
            <div class="step-top"><div class="step-name">2. Quantitative Multi-Signal Engine</div><span class="step-pill em">signalHash</span></div>
            <div class="step-body">Fetches live Gate.io <code>HSK/USDT</code> 15m candles &amp; Mainnet 177 V3 <code>slot0()</code>, sizes by realized volatility, and commits deterministic <code>keccak256(trace)</code> on-chain.</div>
          </div>

          <div class="step-card" id="s3Card3">
            <div class="step-top"><div class="step-name">3. Live Adversarial Attack Simulator</div><span class="step-pill rd">EVM REVERTS</span></div>
            <div class="step-body">Fires <code>$2,500</code> oversize swap, <code>3.20%</code> MEV sandwich &amp; <code>-25%</code> WHSK flash crash. Vault reverts every attack, latches breaker &amp; still executes <code>Owner Withdraw $500</code> cleanly.</div>
          </div>
        </div>

        <div class="browser-frame">
          <div class="browser-bar">
            <div class="mac-dots"><span class="d1"></span><span class="d2"></span><span class="d3"></span></div>
            <div class="url-pill" id="s3Url">{html.escape(LIVE_WEB_URL)}</div>
            <div class="url-tag" id="s3Tag">NL POLICY + AI ENGINE</div>
          </div>
          <div class="browser-viewport">
            <img id="imgPolicy" src="{to_data_uri(captures['web_policy'])}" alt="NL Policy and Multi-Signal AI Engine" />
            <img id="imgAttack" src="{to_data_uri(captures['web_attack'])}" alt="Adversarial Simulator and Circuit Breaker" style="opacity:0;" />
            <img id="imgReg" src="{to_data_uri(captures['web_registry'])}" alt="HashKey Contract Registry" style="opacity:0;" />
            <div class="callout-pill" id="s3Callout">Selector 0x63b348a6 · Live HSK/USDT EMA-9/21 + RSI-14 + signalHash</div>
          </div>
        </div>
      </div>
    </div>

    <!-- SCENE 4: VERIFICATION PROOFS & HASHKEY CHAIN TELEMETRY -->
    <div class="scene" id="scene4">
      <div class="s4-grid">
        <div class="s4-left">
          <div>
            <div class="eyebrow" style="margin-bottom:8px;">HASHKEY CHAIN REGISTRY · DYNAMIC DEPLOYMENTS.JSON PROOF</div>
            <div class="sec-head" style="font-size:36px;">On-Chain Targets &amp; <span>Verified Proofs</span></div>
          </div>
          <div class="tx-table">
            <div class="tx-head"><div>Network / Block</div><div>Contract / Proof Action &amp; Address / TX</div><div style="text-align:right;">Status</div></div>
            {proof_rows_html}
          </div>
        </div>

        <div class="term-box">
          <div class="term-head">
            <div class="mac-dots"><span class="d1"></span><span class="d2"></span><span class="d3"></span></div>
            <span>forge test -vv &amp;&amp; node agent/test_agent.mjs</span>
            <span style="color:var(--emerald);font-weight:700;">EXIT 0</span>
          </div>
          <div class="term-body">
            <div class="term-cmd">$ cd contracts &amp;&amp; forge test -vv</div>
            <div id="termScroll"></div>
          </div>
          <div class="term-foot">
            <div>
              <div class="pass-big">30/30 FOUNDRY · 12/12 AGENT</div>
              <div class="pass-sub">4 × 1,000-run fuzz suites (4,000 runs) · 0 failures</div>
            </div>
            <div class="tx-badge em">MIT · AUDITED</div>
          </div>
        </div>
      </div>
    </div>

    <!-- SCENE 5: CALL TO ACTION -->
    <div class="scene" id="scene5">
      <div class="s5-wrap">
        <div class="cta-logo-row">
          <div class="cta-icon">AE</div>
          <div class="cta-title">AegisHSK</div>
        </div>
        <div class="cta-sub">Non-Custodial <strong style="color:#7dd3fc;">7-Rail EVM Risk Vault</strong> &amp; Deterministic Multi-Signal AI Trading Agent on <strong style="color:#fbbf24;">HashKey Chain</strong></div>
        <div class="cta-chips">
          <div class="cta-chip">✓ 30/30 Foundry Tests (4,000 Fuzz Runs)</div>
          <div class="cta-chip cy">✓ 12/12 Zero-Dep AI Agent Tests</div>
          <div class="cta-chip am">✓ HSKSwap V3 TWAP + 7 Atomic Rails</div>
          <div class="cta-chip">✓ 100% Open-Source MIT</div>
        </div>
        <div class="cta-links">
          <div class="link-card">
            <div class="link-lbl">GitHub Repository (MIT)</div>
            <div class="link-url">{html.escape(GITHUB_URL)}</div>
          </div>
          <div class="link-card">
            <div class="link-lbl">Live Interactive Web App</div>
            <div class="link-url">{html.escape(LIVE_WEB_URL)}</div>
          </div>
          <div class="link-card">
            <div class="link-lbl">{html.escape(cta_net_label)}</div>
            <div class="link-url">{html.escape(cta_net_url)}</div>
          </div>
        </div>
        <div class="cta-foot">DoraHacks HSK Chain Horizon Hackathon · Seoul · Track 1: AI Agent Trading · Contact @tamngo225</div>
      </div>
    </div>
  </div>

  <!-- Subtitle Ribbon -->
  <div class="sub-bar">
    <div class="sub-pill" id="subPill">{captions[0][2]}</div>
  </div>

<script>
const CFG = {json.dumps(stage_cfg)};
const TEST_LINES = [
  {{ t: 'pass', s: '[PASS] test_02_GuardedSwapHappyPathBuyAndSell()' }},
  {{ t: 'pass', s: '[PASS] test_06_OwnerWithdrawScalesHighWaterMarkWithoutFalseBreaker()' }},
  {{ t: 'pass', s: '[PASS] test_07_OwnerCanEmergencyWithdrawWhilePausedAndTripped()' }},
  {{ t: 'pass', s: '[PASS] test_09_RevertWhenHeartbeatExpiresAndRecoverOnHeartbeat()' }},
  {{ t: 'pass', s: '[PASS] test_13_RevertWhenSingleTradeExceedsNotionalCap()' }},
  {{ t: 'pass', s: '[PASS] test_15_Rolling24hPreventsMidnightDoubleSpend()' }},
  {{ t: 'pass', s: '[PASS] test_16_RevertOnExcessiveSlippageOrSandwichAttack()' }},
  {{ t: 'pass', s: '[PASS] test_17_RevertWhenMaliciousRouterShortDeliversTokens()' }},
  {{ t: 'pass', s: '[PASS] test_18_AgentCannotBypassPolicySlippageWithZeroMinOut()' }},
  {{ t: 'pass', s: '[PASS] test_19_DrawdownCircuitBreakerBlocksAgentAndLatches()' }},
  {{ t: 'pass', s: '[PASS] test_21_ReentrancyAttackBlocked()' }},
  {{ t: 'pass', s: '[PASS] test_25_HskSwapV3TwapQuoterMatchesRealMainnetPoolPrice()' }},
  {{ t: 'pass', s: '[PASS] testFuzz_26_PerTradeCapNeverBypassed (runs: 1000)' }},
  {{ t: 'pass', s: '[PASS] testFuzz_27_SlippageRailNeverBypassed (runs: 1000)' }},
  {{ t: 'pass', s: '[PASS] testFuzz_28_SolvencyAndOwnerWithdrawInvariant (runs: 1000)' }},
  {{ t: 'pass', s: '[PASS] testFuzz_29_DrawdownBreakerInvariant (runs: 1000)' }},
  {{ t: 'ok',   s: 'Suite result: ok. 30 passed; 0 failed; 0 skipped (325ms)' }},
  {{ t: 'ok',   s: 'node agent/test_agent.mjs -> 12/12 PASS (Keccak/ABI + Live RPC)' }},
];
document.getElementById('termScroll').innerHTML = TEST_LINES.map(l =>
  l.t === 'ok'
    ? `<div class="t-line"><span class="t-ok">${{l.s}}</span></div>`
    : `<div class="t-line"><span class="t-pass">✓</span> ${{l.s}}</div>`
).join('');

function clamp(v, a, b) {{ return Math.max(a, Math.min(b, v)); }}
function smooth(x) {{ const c = clamp(x, 0, 1); return c * c * (3 - 2 * c); }}

window.renderFrame = function(t) {{
  document.getElementById('progFill').style.width = `${{clamp((t / CFG.total) * 100, 0, 100).toFixed(3)}}%`;
  document.getElementById('liveDot').style.opacity = (0.62 + 0.38 * Math.sin(t * 4.5)).toFixed(3);

  const B = CFG.boundaries;
  let sIdx = 0;
  for (let i = B.length - 1; i >= 0; i--) {{
    if (t >= B[i]) {{ sIdx = i; break; }}
  }}
  for (let i = 0; i < 5; i++) {{
    document.getElementById(`ch${{i+1}}`).className = 'ch-pill' + (i === sIdx ? ' active' : (i < sIdx ? ' done' : ''));
    document.getElementById(`scene${{i+1}}`).style.opacity = (i === sIdx) ? '1' : '0';
  }}

  let cap = CFG.captions[CFG.captions.length - 1][2];
  for (const [a, b, h] of CFG.captions) {{
    if (t >= a && t < b) {{ cap = h; break; }}
  }}
  const sub = document.getElementById('subPill');
  if (sub._last !== cap) {{ sub.innerHTML = cap; sub._last = cap; }}

  // Scene 1 subtle Ken Burns
  if (sIdx === 0) {{
    const p = clamp(t / Math.max(B[1], 1), 0, 1);
    document.getElementById('imgHero').style.transform = `scale(${{(1.0 + p * 0.035).toFixed(4)}})`;
  }}

  // Scene 2 sequential 7-rail illumination
  if (sIdx === 1) {{
    const dur = B[2] - B[1];
    const lt = clamp((t - B[1]) / Math.max(dur, 1), 0, 0.999);
    const activeRail = Math.min(7, Math.floor(lt * 7) + 1);
    for (let i = 1; i <= 7; i++) {{
      document.getElementById(`rail${{i}}`).className = 'rail-item' + (i === activeRail ? ' lit' : '');
    }}
  }}

  // Scene 3 crossfade Policy+AI -> Adversarial Breaker -> Registry
  if (sIdx === 2) {{
    const dur = B[3] - B[2];
    const lt = t - B[2];
    const p1End = dur * 0.44;
    const p2End = dur * 0.86;
    const iPol = document.getElementById('imgPolicy');
    const iAtk = document.getElementById('imgAttack');
    const iReg = document.getElementById('imgReg');
    const tag = document.getElementById('s3Tag');
    const call = document.getElementById('s3Callout');
    const c1 = document.getElementById('s3Card1');
    const c2 = document.getElementById('s3Card2');
    const c3 = document.getElementById('s3Card3');

    if (lt < p1End) {{
      const p = clamp(lt / p1End, 0, 1);
      iPol.style.opacity = '1'; iPol.style.transform = `scale(${{(1.0 + p * 0.035).toFixed(4)}})`;
      iAtk.style.opacity = '0'; iReg.style.opacity = '0';
      c1.className = p < 0.5 ? 'step-card lit-cy' : 'step-card';
      c2.className = p >= 0.5 ? 'step-card lit-em' : 'step-card';
      c3.className = 'step-card';
      tag.className = 'url-tag'; tag.textContent = p < 0.5 ? 'NL POLICY COMPILER' : 'MULTI-SIGNAL ENGINE';
      call.className = p < 0.5 ? 'callout-pill' : 'callout-pill green';
      call.textContent = p < 0.5
        ? 'setPolicy(0x63b348a6) · Plain English → Validated Solidity ABI'
        : 'EMA-9/21 · RSI-14 · Realized Vol Sizing + keccak256 signalHash';
    }} else if (lt < p2End) {{
      const f = smooth((lt - p1End) / 0.55);
      const p = clamp((lt - p1End) / (p2End - p1End), 0, 1);
      iPol.style.opacity = (1 - f).toFixed(3);
      iAtk.style.opacity = f.toFixed(3); iAtk.style.transform = `scale(${{(1.0 + p * 0.035).toFixed(4)}})`;
      iReg.style.opacity = '0';
      c1.className = 'step-card'; c2.className = 'step-card'; c3.className = 'step-card lit-rd';
      tag.className = 'url-tag red'; tag.textContent = 'ADVERSARIAL REVERTS';
      call.className = 'callout-pill red';
      call.textContent = 'Oversize + Sandwich + Flash Crash REVERTED · Owner Withdraw $500 OK ✓';
    }} else {{
      const f = smooth((lt - p2End) / 0.55);
      iPol.style.opacity = '0';
      iAtk.style.opacity = (1 - f).toFixed(3);
      iReg.style.opacity = f.toFixed(3);
      c1.className = 'step-card'; c2.className = 'step-card'; c3.className = 'step-card lit-em';
      tag.className = 'url-tag green'; tag.textContent = 'VERIFIED REGISTRY';
      call.className = 'callout-pill green';
      call.textContent = '30/30 Foundry + 12/12 Agent PASS · HashKey Chain 133 & 177';
    }}
  }}

  // Scene 4 row highlight + terminal progressive reveal
  if (sIdx === 3) {{
    const dur = B[4] - B[3];
    const lt = clamp((t - B[3]) / Math.max(dur, 1), 0, 0.999);
    const activeRow = Math.min(CFG.proofCount, Math.floor(lt * CFG.proofCount) + 1);
    for (let i = 1; i <= CFG.proofCount; i++) {{
      const el = document.getElementById(`txRow${{i}}`);
      if (el) el.className = 'tx-row' + (i === activeRow ? ' active' : '');
    }}
    const nodes = document.getElementById('termScroll').children;
    const vis = Math.min(nodes.length, Math.max(5, Math.floor(5 + lt * (nodes.length - 4))));
    for (let i = 0; i < nodes.length; i++) {{
      nodes[i].style.opacity = i < vis ? '1' : '0.10';
    }}
  }}
}};
</script>
</body>
</html>
"""
    stage_path = BUILD_DIR / "stage.html"
    stage_path.write_text(html_doc, encoding="utf-8")
    return stage_path


async def render_stage_to_mp4(stage_path: Path, timeline: dict[str, Any], preview_only: bool = False) -> None:
    """Render stage.html frames via pure-Python CDP into FFmpeg H.264/AAC MP4."""
    total_frames = int(timeline["total_frames"])
    total_dur = float(timeline["total_duration"])
    master_wav = timeline["master_wav"]
    stage_url = stage_path.resolve().as_uri()

    async with CDPBrowser(1920, 1080) as br:
        await br.set_viewport(1920, 1080, 1.0)
        await br.navigate(stage_url, wait_sec=1.2)
        await br.eval_js("document.fonts.ready", await_promise=True)

        if preview_only:
            QA_DIR.mkdir(parents=True, exist_ok=True)
            for idx, frac in enumerate([0.0, 0.14, 0.25, 0.38, 0.52, 0.65, 0.78, 0.87, 0.96], 1):
                sec = round(total_dur * frac, 3)
                await br.eval_js(f"window.renderFrame({sec})")
                (QA_DIR / f"preview_{idx}.png").write_bytes(await br.screenshot_bytes("png"))
            print(f"[preview] Wrote 9 preview PNGs to {QA_DIR}")
            return

        DEMO_DIR.mkdir(parents=True, exist_ok=True)
        ff_cmd = [
            "ffmpeg",
            "-y",
            "-v",
            "warning",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "-framerate",
            str(FPS),
            "-i",
            "pipe:0",
            "-i",
            master_wav,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "libx264",
            "-preset",
            "medium",
            "-crf",
            "18",
            "-pix_fmt",
            "yuv420p",
            "-profile:v",
            "high",
            "-level",
            "4.1",
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-color_range",
            "tv",
            "-r",
            str(FPS),
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            "-ac",
            "2",
            "-movflags",
            "+faststart",
            "-shortest",
            str(OUT_MP4),
        ]
        ff = subprocess.Popen(ff_cmd, stdin=subprocess.PIPE)
        assert ff.stdin is not None
        t0 = time.time()
        try:
            for f in range(total_frames):
                sec = f / FPS
                await br.eval_js(f"window.renderFrame({sec:.6f})")
                frame_bytes = await br.screenshot_bytes("jpeg", quality=92)
                ff.stdin.write(frame_bytes)
                if f % 300 == 0 or f == total_frames - 1:
                    el = time.time() - t0
                    pct = (f + 1) / total_frames * 100.0
                    print(f"  [render] frame {f + 1}/{total_frames} ({pct:.1f}%) in {el:.1f}s", flush=True)
        finally:
            ff.stdin.close()
        rc = ff.wait()
        if rc != 0:
            raise RuntimeError(f"FFmpeg exited with code {rc}")
        print(f"[render] COMPLETE: {OUT_MP4} ({OUT_MP4.stat().st_size / (1024 * 1024):.2f} MiB)")


def run_qa(timeline: dict[str, Any]) -> dict[str, Any]:
    """Run Gate 3 QA: ffprobe sync, ebur128 loudness, true Frame 0, and 3x3 contact sheet."""
    QA_DIR.mkdir(parents=True, exist_ok=True)
    probe = json.loads(
        subprocess.check_output(
            ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(OUT_MP4)],
            text=True,
        )
    )
    v_stream = next(s for s in probe["streams"] if s["codec_type"] == "video")
    a_stream = next(s for s in probe["streams"] if s["codec_type"] == "audio")
    v_dur = float(v_stream.get("duration") or probe["format"]["duration"])
    a_dur = float(a_stream.get("duration") or probe["format"]["duration"])
    sync_diff = abs(v_dur - a_dur)

    eb = subprocess.run(
        ["ffmpeg", "-i", str(OUT_MP4), "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True,
        text=True,
        check=False,
    )
    i_match = re.findall(r"I:\s*(-?\d+\.\d+)\s*LUFS", eb.stderr)
    tp_match = re.findall(r"Peak:\s*(-?\d+\.\d+)\s*dBFS", eb.stderr)
    lufs = float(i_match[-1]) if i_match else float("nan")
    peak_dbfs = float(tp_match[-1]) if tp_match else float("nan")

    # True encoded Frame 0
    frame0_path = QA_DIR / "frame0.jpg"
    subprocess.check_call(
        ["ffmpeg", "-y", "-v", "error", "-i", str(OUT_MP4), "-frames:v", "1", "-q:v", "2", str(frame0_path)]
    )

    # 3x3 Contact Sheet covering all 5 chapters evenly
    cs_path = QA_DIR / "contact_sheet.jpg"
    sample_fracs = [0.005, 0.14, 0.26, 0.36, 0.48, 0.61, 0.73, 0.84, 0.95]
    thumbs: list[Path] = []
    for idx, frac in enumerate(sample_fracs, 1):
        ts = max(0.0, min(v_dur - 0.1, v_dur * frac))
        tp = QA_DIR / f"_cs_{idx}.jpg"
        subprocess.check_call(
            [
                "ffmpeg",
                "-y",
                "-v",
                "error",
                "-ss",
                f"{ts:.3f}",
                "-i",
                str(OUT_MP4),
                "-frames:v",
                "1",
                "-vf",
                "scale=640:360",
                "-q:v",
                "2",
                str(tp),
            ]
        )
        thumbs.append(tp)

    from PIL import Image

    sheet = Image.new("RGB", (640 * 3, 360 * 3), (5, 9, 20))
    for i, tp in enumerate(thumbs):
        im = Image.open(tp)
        sheet.paste(im, ((i % 3) * 640, (i // 3) * 360))
        im.close()
        tp.unlink(missing_ok=True)
    sheet.save(cs_path, quality=92)

    qa = {
        "mp4": str(OUT_MP4),
        "size_mib": round(OUT_MP4.stat().st_size / (1024 * 1024), 2),
        "width": int(v_stream["width"]),
        "height": int(v_stream["height"]),
        "fps": v_stream.get("r_frame_rate"),
        "v_codec": v_stream.get("codec_name"),
        "a_codec": a_stream.get("codec_name"),
        "sample_rate": int(a_stream.get("sample_rate", 0)),
        "video_dur": round(v_dur, 4),
        "audio_dur": round(a_dur, 4),
        "sync_diff": round(sync_diff, 4),
        "lufs": lufs,
        "peak_dbfs": peak_dbfs,
        "frame0": str(frame0_path),
        "contact_sheet": str(cs_path),
        "pass": (
            int(v_stream["width"]) == 1920
            and int(v_stream["height"]) == 1080
            and sync_diff <= 0.05
            and (-14.5 <= lufs <= -13.5)
            and (peak_dbfs <= -1.0)
        ),
    }
    (QA_DIR / "qa_report.json").write_text(json.dumps(qa, indent=2), encoding="utf-8")
    print("[qa] REPORT:", json.dumps(qa, indent=2))
    if not qa["pass"]:
        raise RuntimeError(f"Gate 3 QA FAILED: {qa}")
    return qa


async def main() -> None:
    parser = argparse.ArgumentParser(description="Build AegisHSK 90s broadcast demo MP4.")
    parser.add_argument("--preview", action="store_true", help="Render 9 preview PNGs only.")
    parser.add_argument("--skip-asr", action="store_true", help="Skip faster-whisper ASR audit.")
    args = parser.parse_args()

    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    dep = load_deployment_state()
    print(f"[config] AegisHSK live_deployed={dep['live_deployed']} | testnet_status={dep['testnet']['status']}")

    captures = await capture_live_webapp(dep)
    beats = build_narration_beats(dep)
    timeline = await synthesize_voice(beats, run_asr=not args.skip_asr)
    stage_path = build_stage_html(dep, timeline, captures)
    await render_stage_to_mp4(stage_path, timeline, preview_only=args.preview)
    if not args.preview:
        run_qa(timeline)


if __name__ == "__main__":
    asyncio.run(main())
