import os
from pathlib import Path
import threading
import torch
from flask import Flask, request, jsonify
from transformers import BertTokenizer
from model import MetaCognitiveSupervisor

print("Initializing RoboUmp Supervisor Flask app...")
app = Flask(__name__)

BASE_DIR = Path(__file__).resolve().parent
MODEL_PATH = BASE_DIR / os.environ.get("SUPERVISOR_MODEL_FILE", "supervisor_model.pth")
device = torch.device("cpu")

tokenizer = BertTokenizer.from_pretrained("bert-base-uncased")
model = MetaCognitiveSupervisor().to(device)
model.eval()

_model_lock = threading.Lock()
_loaded_mtime = None


def maybe_reload_weights():
    """Hot-reloads supervisor_model.pth automatically whenever NSSM feedback_daemon finishes retraining."""
    global _loaded_mtime
    if not MODEL_PATH.exists():
        return False

    mtime = MODEL_PATH.stat().st_mtime
    if _loaded_mtime == mtime:
        return True

    with _model_lock:
        mtime = MODEL_PATH.stat().st_mtime
        if _loaded_mtime != mtime:
            state = torch.load(MODEL_PATH, map_location=device)
            model.load_state_dict(state)
            model.eval()
            _loaded_mtime = mtime
            print(f"[Supervisor] Loaded weights from {MODEL_PATH} (mtime={mtime}).")
    return True


maybe_reload_weights()


@app.route("/health", methods=["GET"])
def health():
    has_weights = maybe_reload_weights()
    return jsonify({
        "status": "ok",
        "weights_loaded": has_weights,
        "weights_mtime": _loaded_mtime,
    })


@app.route("/predict", methods=["POST"])
def predict():
    data = request.get_json(silent=True)
    if not data or "question" not in data or "rule" not in data:
        return jsonify({"error": "Missing 'question' or 'rule' in request body"}), 400

    if not maybe_reload_weights():
        return jsonify({
            "is_likely_correct": True,
            "correctness_probability": 0.75,
            "reason": "Untrained bootstrap mode (waiting for first supervisor_model.pth checkpoint)"
        })

    ruleset = data.get("ruleset", "NCAA")
    reasoning_chain = f"[{ruleset}] Question: {data['question']} [SEP] Rule: {data['rule']}"

    encoded = tokenizer(
        reasoning_chain,
        add_special_tokens=True,
        max_length=512,
        return_token_type_ids=False,
        padding="max_length",
        truncation=True,
        return_attention_mask=True,
        return_tensors="pt",
    )

    input_ids = encoded["input_ids"].to(device)
    attention_mask = encoded["attention_mask"].to(device)

    with _model_lock, torch.no_grad():
        probability = model(input_ids, attention_mask)

    score = float(probability.item())
    return jsonify({
        "is_likely_correct": score > 0.5,
        "correctness_probability": score,
    })


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 8080)))
