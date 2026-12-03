# Optional, nicer neural voice (needs internet): pip install edge-tts
#   python scripts/make_answers_edge.py   (writes .mp3 files; set "audio": "q1.mp3" in your script json)
import asyncio, json, os, sys, hashlib, edge_tts

script = sys.argv[1] if len(sys.argv) > 1 else "interview-script.json"
out = sys.argv[2] if len(sys.argv) > 2 else "fixtures/answers"
os.makedirs(out, exist_ok=True)

async def main():
    data = json.load(open(script))
    items = []
    for key in ("prelude", "items", "bank"):
        items.extend(data.get(key) or [])
    # The "fixed" greeting/intro/outro block is spoken by the app, not by the candidate.
    for it in items:
        path = os.path.join(out, it["audio"])
        await edge_tts.Communicate(it["answer"], "en-US-AriaNeural", rate="-5%").save(path)
        # Write SHA-256 of the exact answer text for staleness checking
        h = hashlib.sha256(it["answer"].encode("utf-8")).hexdigest()
        with open(path + ".txthash", "w") as f:
            f.write(h)
        print("wrote", path, "(hash:", h, ")")

asyncio.run(main())