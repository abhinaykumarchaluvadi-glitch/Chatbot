import json
import os
from pathlib import Path
from dotenv import load_dotenv
from flask import Flask, Response, jsonify, render_template, request, stream_with_context
from groq import Groq, AuthenticationError, RateLimitError, APIError

load_dotenv(override=True)

BASE_DIR = Path(__file__).resolve().parent
app = Flask(
    __name__,
    template_folder=str(BASE_DIR / "templates"),
    static_folder=str(BASE_DIR / "static"),
)

DEFAULT_MODEL = "llama-3.3-70b-versatile"
FALLBACK_MODELS = [
    "llama-3.3-70b-versatile",
    "llama-3.1-8b-instant",
    "openai/gpt-oss-120b",
    "qwen/qwen3-32b",
]


def get_api_key() -> str:
    """Read GROQ_API_KEY from request header, local .env, or process env."""
    hdr = (request.headers.get("X-Groq-Key") or "").strip() if request else ""
    if hdr:
        return hdr
    env_path = BASE_DIR / ".env"
    if env_path.exists():
        load_dotenv(env_path, override=True)
    key = (os.getenv("GROQ_API_KEY") or "").strip()
    if key in ("", "your_groq_api_key_here"):
        return ""
    return key


def get_client() -> Groq | None:
    key = get_api_key()
    return Groq(api_key=key) if key else None


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/status")
def status():
    has_key = bool(get_api_key())
    return jsonify({"configured": has_key, "default_model": DEFAULT_MODEL})


@app.route("/api/models")
def list_models():
    client = get_client()
    if not client:
        return jsonify({"configured": False, "models": FALLBACK_MODELS})
    try:
        resp = client.models.list()
        ids = [
            m.id
            for m in resp.data
            if m.id and not any(x in m.id.lower() for x in ("whisper", "guard", "tts", "orpheus", "playai", "allam", "arabic"))
        ]
        # Keep English-strong general models first instead of alphabetical order.
        preferred = [m for m in FALLBACK_MODELS if m in ids]
        others = sorted(m for m in ids if m not in preferred)
        return jsonify({"configured": True, "models": (preferred + others) or FALLBACK_MODELS})
    except AuthenticationError:
        return jsonify({"configured": True, "error": "Invalid GROQ_API_KEY in .env.", "models": FALLBACK_MODELS}), 401
    except Exception as exc:
        return jsonify({"configured": True, "error": str(exc), "models": FALLBACK_MODELS}), 200


@app.route("/api/chat", methods=["POST"])
def chat():
    client = get_client()
    if not client:
        return jsonify({"error": "Missing GROQ_API_KEY. Paste your key in the box above (or set GROQ_API_KEY in .env / Vercel env vars)."}), 400

    data = request.get_json(silent=True) or {}
    messages = data.get("messages") or []
    model = (data.get("model") or DEFAULT_MODEL).strip()
    system_prompt = (data.get("system") or "You are a helpful, clear, and concise AI assistant. Always respond in English unless the user explicitly asks for another language.").strip()
    try:
        temperature = max(0.0, min(2.0, float(data.get("temperature", 0.7))))
    except (TypeError, ValueError):
        temperature = 0.7

    clean_messages = [{"role": "system", "content": system_prompt}]
    for msg in messages[-20:]:
        role = msg.get("role")
        content = (msg.get("content") or "").strip()
        if role in ("user", "assistant") and content:
            clean_messages.append({"role": role, "content": content})

    if len(clean_messages) < 2 or clean_messages[-1]["role"] != "user":
        return jsonify({"error": "Send a non-empty message."}), 400

    def generate():
        try:
            stream = client.chat.completions.create(
                model=model,
                messages=clean_messages,
                temperature=temperature,
                stream=True,
            )
            for chunk in stream:
                delta = chunk.choices[0].delta.content if chunk.choices else None
                if delta:
                    yield f"data: {json.dumps({'content': delta})}\n\n"
            yield "data: [DONE]\n\n"
        except AuthenticationError:
            yield f"data: {json.dumps({'error': 'Invalid GROQ_API_KEY. Check your .env file.'})}\n\n"
        except RateLimitError:
            yield f"data: {json.dumps({'error': 'Groq rate limit reached. Wait a moment and try again.'})}\n\n"
        except APIError as exc:
            yield f"data: {json.dumps({'error': getattr(exc, 'message', str(exc))})}\n\n"
        except Exception as exc:
            yield f"data: {json.dumps({'error': str(exc)})}\n\n"

    return Response(
        stream_with_context(generate()),
        mimetype="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


if __name__ == "__main__":
    port = int(os.getenv("PORT", "5000"))
    print(f"Groq Chatbot running at http://localhost:{port}")
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
