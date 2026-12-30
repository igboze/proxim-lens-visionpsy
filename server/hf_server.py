"""
Lightweight local OpenAI-compatible HTTP server for Tether QVAC VisionPsy2-850M / 490M
using stock Hugging Face Transformers (Qwen3_5ForConditionalGeneration, no trust_remote_code).

Quick start:
  pip install "transformers>=5.9" torch torchvision pillow fastapi uvicorn
  python server/hf_server.py --model qvac/VisionPsy2-850M --port 8080
"""

import argparse
import base64
import io
import time
import uuid
import torch
from PIL import Image
from fastapi import FastAPI
from pydantic import BaseModel
import uvicorn
from transformers import AutoModelForImageTextToText, AutoProcessor

app = FastAPI(title="QVAC VisionPsy2 Local Server")
MODEL = None
PROCESSOR = None
MODEL_ID = "qvac/VisionPsy2-850M"


class ChatRequest(BaseModel):
    model: str | None = None
    messages: list[dict]
    max_tokens: int = 1024
    temperature: float = 0.0
    chat_template_kwargs: dict | None = None


def decode_data_url(url: str) -> Image.Image:
    if url.startswith("data:"):
        _, b64 = url.split(",", 1)
        return Image.open(io.BytesIO(base64.b64decode(b64))).convert("RGB")
    raise ValueError("Provide a base64 data:image/... URL")


@app.get("/health")
def health():
    return {"ok": True, "model": MODEL_ID}


@app.get("/v1/models")
def list_models():
    return {"object": "list", "data": [{"id": MODEL_ID, "object": "model"}]}


@app.post("/v1/chat/completions")
def chat_completions(req: ChatRequest):
    hf_messages = []
    images = []
    for msg in req.messages:
        role = msg.get("role", "user")
        content = msg.get("content", "")
        if isinstance(content, str):
            hf_messages.append({"role": role, "content": [{"type": "text", "text": content}]})
            continue
        blocks = []
        for item in content:
            t = item.get("type")
            if t == "image_url":
                img = decode_data_url(item["image_url"]["url"])
                images.append(img)
                blocks.append({"type": "image", "image": img})
            elif t == "text":
                blocks.append({"type": "text", "text": item["text"]})
        hf_messages.append({"role": role, "content": blocks})

    enable_thinking = bool((req.chat_template_kwargs or {}).get("enable_thinking", False))
    inputs = PROCESSOR.apply_chat_template(
        hf_messages,
        add_generation_prompt=True,
        tokenize=True,
        return_dict=True,
        return_tensors="pt",
        enable_thinking=enable_thinking,
    ).to(MODEL.device)

    do_sample = req.temperature > 0
    gen_kwargs = {
        "max_new_tokens": int(req.max_tokens or 1024),
        "do_sample": do_sample,
    }
    if do_sample:
        gen_kwargs["temperature"] = req.temperature

    with torch.inference_mode():
        out = MODEL.generate(**inputs, **gen_kwargs)

    prompt_len = inputs["input_ids"].shape[1]
    text = PROCESSOR.decode(out[0, prompt_len:], skip_special_tokens=True)

    return {
        "id": f"chatcmpl-{uuid.uuid4().hex[:12]}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": MODEL_ID,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": text},
                "finish_reason": "stop",
            }
        ],
    }


def main():
    global MODEL, PROCESSOR, MODEL_ID
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="qvac/VisionPsy2-850M")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8080)
    args = parser.parse_args()

    MODEL_ID = args.model
    dtype = torch.bfloat16 if torch.cuda.is_available() else torch.float32
    print(f"Loading {MODEL_ID} (dtype={dtype})...")
    PROCESSOR = AutoProcessor.from_pretrained(MODEL_ID)
    MODEL = AutoModelForImageTextToText.from_pretrained(
        MODEL_ID, dtype=dtype, device_map="auto"
    )
    print(f"VisionPsy2 local server ready at http://{args.host}:{args.port}/v1")
    uvicorn.run(app, host=args.host, port=args.port)


if __name__ == "__main__":
    main()
