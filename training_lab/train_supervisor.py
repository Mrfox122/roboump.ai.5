import json
import os
import subprocess
from pathlib import Path
import psycopg2
import pandas as pd
import torch
import torch.nn as nn
from torch.utils.data import DataLoader, Dataset
from transformers import BertTokenizer, BertModel
from sklearn.model_selection import train_test_split
from dotenv import load_dotenv

# --- PATHS & CONFIGURATION ---
BASE_DIR = Path(__file__).resolve().parent
REPO_ROOT = BASE_DIR.parent
SUPERVISOR_DIR = REPO_ROOT / "supervisor_service"

MODEL_NAME = "bert-base-uncased"
MAX_LEN = 512
BATCH_SIZE = 4
EPOCHS = 3
LEARNING_RATE = 2e-5
SAVED_MODEL_PATH = SUPERVISOR_DIR / "supervisor_model.pth"
RESUME_CKPT_PATH = BASE_DIR / "supervisor_checkpoint_latest.pt"
WORKER_NAME = "nssm_feedback_daemon"

VALID_FEEDBACK_TYPES = (
    "GOOD",
    "WRONG_RULE",
    "WRONG_EXPLANATION",
    "WRONG_EXPLANATION,WRONG_RULE",
    "OTHER_ISSUE",
)


def resolve_database_url():
    """Resolves NETLIFY_DATABASE_URL from env, parent .env, or linked Netlify CLI."""
    load_dotenv(dotenv_path=REPO_ROOT / ".env")
    db_url = os.getenv("NETLIFY_DATABASE_URL")
    if db_url:
        return db_url
    try:
        out = subprocess.check_output(
            ["npx", "netlify", "env:list", "--json"],
            cwd=str(REPO_ROOT),
            text=True,
            shell=(os.name == "nt"),
        )
        return json.loads(out).get("NETLIFY_DATABASE_URL")
    except Exception:
        return None


def build_reasoning_chain(row):
    """
    Builds a rich input sequence for BERT so it can evaluate BOTH rule selection
    (WRONG_RULE) and explanation fidelity (WRONG_EXPLANATION).
    """
    ruleset = str(row.get("ruleset") or "NCAA").strip()
    question = str(row.get("user_question") or "").strip()
    rule_text = str(row.get("selected_rule") or "").strip()
    ai_answer = str(row.get("ai_answer") or "").strip()

    if not rule_text or rule_text == "Combined in single call":
        if "Official Rulebook Text" in ai_answer:
            rule_text = ai_answer.split("Official Rulebook Text")[-1].lstrip(":*# \n")
        else:
            rule_text = ai_answer

    explanation = ai_answer.split("Official Rulebook Text")[0].strip()[:600]
    return f"[{ruleset}] Question: {question} [SEP] Rule: {rule_text[:900]} [SEP] Answer: {explanation}"


def fetch_training_data(db_url):
    """Connects to Neon DB and fetches strictly human-rated interactions (never unrated NO_FEEDBACK rows)."""
    print("Connecting to Neon DB to fetch human-rated training data...")
    conn = psycopg2.connect(db_url)
    try:
        query = """
            SELECT id, ruleset, user_question, selected_rule, ai_answer, feedback_type, user_comment
            FROM query_logs
            WHERE feedback_type IN ('GOOD', 'WRONG_RULE', 'WRONG_EXPLANATION', 'WRONG_EXPLANATION,WRONG_RULE', 'OTHER_ISSUE')
              AND length(trim(coalesce(user_question, ''))) > 5
            ORDER BY id ASC
        """
        df = pd.read_sql_query(query, conn)
        df["label"] = df["feedback_type"].apply(lambda x: 1.0 if x == "GOOD" else 0.0)
        df["reasoning_chain"] = df.apply(build_reasoning_chain, axis=1)
        print(f"Fetched {len(df)} human-rated examples ({int(df['label'].sum())} GOOD, {int(len(df) - df['label'].sum())} FLAWED).")
        return df
    finally:
        conn.close()


def save_db_checkpoint(
    db_url,
    *,
    last_log_id=None,
    trained_row_count=None,
    current_epoch=0,
    total_epochs=EPOCHS,
    train_loss=None,
    val_loss=None,
    val_accuracy=None,
    status="training",
    meta=None,
):
    """Persists a durable training savepoint in Neon Postgres so PC power loss never loses state."""
    conn = psycopg2.connect(db_url)
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO supervisor_checkpoints (
                        worker_name, last_processed_log_id, trained_row_count,
                        current_epoch, total_epochs, train_loss, val_loss, val_accuracy,
                        status, checkpoint_meta, updated_at
                    )
                    VALUES (
                        %s, COALESCE(%s, 0), COALESCE(%s, 0),
                        %s, %s, %s, %s, %s,
                        %s, %s::jsonb, NOW()
                    )
                    ON CONFLICT (worker_name) DO UPDATE
                    SET last_processed_log_id = GREATEST(supervisor_checkpoints.last_processed_log_id, COALESCE(EXCLUDED.last_processed_log_id, supervisor_checkpoints.last_processed_log_id)),
                        trained_row_count = CASE WHEN %s IS NOT NULL THEN EXCLUDED.trained_row_count ELSE supervisor_checkpoints.trained_row_count END,
                        current_epoch = EXCLUDED.current_epoch,
                        total_epochs = EXCLUDED.total_epochs,
                        train_loss = COALESCE(EXCLUDED.train_loss, supervisor_checkpoints.train_loss),
                        val_loss = COALESCE(EXCLUDED.val_loss, supervisor_checkpoints.val_loss),
                        val_accuracy = COALESCE(EXCLUDED.val_accuracy, supervisor_checkpoints.val_accuracy),
                        status = EXCLUDED.status,
                        checkpoint_meta = supervisor_checkpoints.checkpoint_meta || EXCLUDED.checkpoint_meta,
                        updated_at = NOW()
                    """,
                    (
                        WORKER_NAME,
                        last_log_id,
                        trained_row_count,
                        current_epoch,
                        total_epochs,
                        train_loss,
                        val_loss,
                        val_accuracy,
                        status,
                        json.dumps(meta or {}),
                        trained_row_count,
                    ),
                )
    finally:
        conn.close()


class ReasoningChainDataset(Dataset):
    def __init__(self, texts, labels, tokenizer, max_len):
        self.texts = texts
        self.labels = labels
        self.tokenizer = tokenizer
        self.max_len = max_len

    def __len__(self):
        return len(self.texts)

    def __getitem__(self, item):
        text = str(self.texts[item])
        label = float(self.labels[item])
        encoding = self.tokenizer(
            text,
            add_special_tokens=True,
            max_length=self.max_len,
            return_token_type_ids=False,
            padding="max_length",
            truncation=True,
            return_attention_mask=True,
            return_tensors="pt",
        )
        return {
            "input_ids": encoding["input_ids"].flatten(),
            "attention_mask": encoding["attention_mask"].flatten(),
            "labels": torch.tensor(label, dtype=torch.float),
        }


class MetaCognitiveSupervisor(nn.Module):
    """Matches supervisor_service/model.py state_dict keys exactly for seamless deployment."""

    def __init__(self, n_classes=1):
        super().__init__()
        self.bert = BertModel.from_pretrained(MODEL_NAME)
        self.classifier = nn.Linear(self.bert.config.hidden_size, n_classes)
        self.sigmoid = nn.Sigmoid()

    def forward(self, input_ids, attention_mask):
        outputs = self.bert(input_ids=input_ids, attention_mask=attention_mask)
        logits = self.classifier(outputs.pooler_output)
        return self.sigmoid(logits)


def atomic_torch_save(obj, target_path: Path):
    target_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target_path.with_suffix(target_path.suffix + ".tmp")
    torch.save(obj, tmp_path)
    os.replace(tmp_path, target_path)


def train_model(db_url=None, resume_if_interrupted=True):
    db_url = db_url or resolve_database_url()
    if not db_url:
        print("ERROR: NETLIFY_DATABASE_URL could not be resolved.")
        return False

    df = fetch_training_data(db_url)
    if df.empty or len(df) < 10:
        print(f"Not enough training data ({len(df)}/10 minimum). Waiting for more user feedback.")
        return False

    max_log_id = int(df["id"].max())
    tokenizer = BertTokenizer.from_pretrained(MODEL_NAME)

    stratify_col = df["label"] if df["label"].nunique() > 1 and df["label"].value_counts().min() >= 2 else None
    df_train, df_val = train_test_split(df, test_size=0.2, random_state=42, stratify=stratify_col)

    train_dataset = ReasoningChainDataset(df_train["reasoning_chain"].to_numpy(), df_train["label"].to_numpy(), tokenizer, MAX_LEN)
    val_dataset = ReasoningChainDataset(df_val["reasoning_chain"].to_numpy(), df_val["label"].to_numpy(), tokenizer, MAX_LEN)

    train_loader = DataLoader(train_dataset, batch_size=BATCH_SIZE, shuffle=True)
    val_loader = DataLoader(val_dataset, batch_size=BATCH_SIZE, shuffle=False)

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Using device: {device}")
    model = MetaCognitiveSupervisor().to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=LEARNING_RATE)
    loss_fn = nn.BCELoss().to(device)

    start_epoch = 0
    best_val_loss = float("inf")

    if resume_if_interrupted and RESUME_CKPT_PATH.exists():
        try:
            ckpt = torch.load(RESUME_CKPT_PATH, map_location=device)
            if ckpt.get("dataset_size") == len(df) and ckpt.get("epoch", 0) < EPOCHS:
                model.load_state_dict(ckpt["model_state_dict"])
                optimizer.load_state_dict(ckpt["optimizer_state_dict"])
                start_epoch = int(ckpt["epoch"])
                best_val_loss = float(ckpt.get("best_val_loss", float("inf")))
                print(f"Resumed interrupted training run from epoch {start_epoch}/{EPOCHS}!")
        except Exception as e:
            print(f"Could not load local resume checkpoint (starting fresh): {e}")

    print("\n--- Starting Training Loop ---")
    for epoch in range(start_epoch, EPOCHS):
        model.train()
        total_train_loss = 0.0
        for batch in train_loader:
            input_ids = batch["input_ids"].to(device)
            attention_mask = batch["attention_mask"].to(device)
            labels = batch["labels"].to(device).unsqueeze(1)

            optimizer.zero_grad()
            outputs = model(input_ids, attention_mask)
            loss = loss_fn(outputs, labels)
            total_train_loss += loss.item()
            loss.backward()
            optimizer.step()

        avg_train_loss = total_train_loss / max(1, len(train_loader))

        # Validation evaluation
        model.eval()
        total_val_loss = 0.0
        correct = 0
        total = 0
        with torch.no_grad():
            for batch in val_loader:
                input_ids = batch["input_ids"].to(device)
                attention_mask = batch["attention_mask"].to(device)
                labels = batch["labels"].to(device).unsqueeze(1)

                probs = model(input_ids, attention_mask)
                val_loss = loss_fn(probs, labels)
                total_val_loss += val_loss.item()
                preds = (probs > 0.5).float()
                correct += int((preds == labels).sum().item())
                total += labels.size(0)

        avg_val_loss = total_val_loss / max(1, len(val_loader))
        val_acc = correct / max(1, total)
        completed_epoch = epoch + 1
        print(
            f"Epoch {completed_epoch}/{EPOCHS} -> Train Loss: {avg_train_loss:.4f} | Val Loss: {avg_val_loss:.4f} | Val Acc: {val_acc:.2%}"
        )

        if avg_val_loss <= best_val_loss:
            best_val_loss = avg_val_loss
            atomic_torch_save(model.state_dict(), SAVED_MODEL_PATH)
            print(f"   Saved improved supervisor weights to '{SAVED_MODEL_PATH}'")

        # Save local & Neon DB epoch savepoint immediately
        atomic_torch_save(
            {
                "epoch": completed_epoch,
                "dataset_size": len(df),
                "best_val_loss": best_val_loss,
                "model_state_dict": model.state_dict(),
                "optimizer_state_dict": optimizer.state_dict(),
            },
            RESUME_CKPT_PATH,
        )
        save_db_checkpoint(
            db_url,
            last_log_id=max_log_id,
            current_epoch=completed_epoch,
            total_epochs=EPOCHS,
            train_loss=avg_train_loss,
            val_loss=avg_val_loss,
            val_accuracy=val_acc,
            status="training" if completed_epoch < EPOCHS else "idle",
            trained_row_count=len(df) if completed_epoch == EPOCHS else None,
            meta={"model_path": str(SAVED_MODEL_PATH), "last_trained_max_log_id": max_log_id},
        )

    if RESUME_CKPT_PATH.exists():
        try:
            RESUME_CKPT_PATH.unlink()
        except OSError:
            pass

    print(f"\n--- Training Complete! Best Val Loss: {best_val_loss:.4f} ---")
    return True


if __name__ == "__main__":
    train_model()
