"""
RoboUmp AI — Always-On Feedback & Self-Improvement Daemon (NSSM Windows Service Ready)

Features:
1. Durable Neon Postgres Savepoints (`supervisor_checkpoints` table):
   - Reads `last_processed_log_id` and `trained_row_count` on boot.
   - Commits a granular database savepoint after EVERY processed feedback row and EVERY training epoch.
   - Handles Windows shutdown / NSSM service stop signals (SIGINT, SIGTERM, SIGBREAK) cleanly,
     flushing its exact cursor and 'stopped_cleanly' status to Neon before exiting.
2. Live Feedback Lesson Sync (`feedback_lessons` + `rule_reliability_scores`):
   - Ensures every GOOD / WRONG_RULE / WRONG_EXPLANATION feedback item is distilled into Neon
     and updates empirical per-rule reliability scores.
3. Automatic Incremental BERT Supervisor Retraining (Lazy-Loaded PyTorch):
   - Keeps idle RAM tiny (~25 MB) and only imports PyTorch/Transformers when an interrupted
     training run needs resuming or `RETRAIN_DELTA` (default 5) new rated feedback items arrive.
"""

import argparse
import json
import os
import signal
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path
import psycopg2
from psycopg2.extras import RealDictCursor
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent
REPO_ROOT = BASE_DIR.parent
WORKER_NAME = "nssm_feedback_daemon"

POLL_INTERVAL_SECONDS = int(os.getenv("FEEDBACK_POLL_SECONDS", "60"))
RETRAIN_MIN_TOTAL = int(os.getenv("FEEDBACK_RETRAIN_MIN_TOTAL", "10"))
RETRAIN_DELTA = int(os.getenv("FEEDBACK_RETRAIN_DELTA", "5"))

shutdown_requested = False


def _handle_shutdown_signal(signum, _frame):
    global shutdown_requested
    print(f"[Daemon] Shutdown signal ({signum}) received. Finishing current atomic step and saving DB checkpoint...")
    shutdown_requested = True


signal.signal(signal.SIGINT, _handle_shutdown_signal)
signal.signal(signal.SIGTERM, _handle_shutdown_signal)
if hasattr(signal, "SIGBREAK"):
    signal.signal(signal.SIGBREAK, _handle_shutdown_signal)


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


def update_checkpoint_status(db_url, status, meta=None):
    conn = psycopg2.connect(db_url)
    try:
        with conn:
            with conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO supervisor_checkpoints (worker_name, status, checkpoint_meta, updated_at)
                    VALUES (%s, %s, %s::jsonb, NOW())
                    ON CONFLICT (worker_name) DO UPDATE
                    SET status = EXCLUDED.status,
                        checkpoint_meta = supervisor_checkpoints.checkpoint_meta || EXCLUDED.checkpoint_meta,
                        updated_at = NOW()
                    """,
                    (WORKER_NAME, status, json.dumps(meta or {})),
                )
    finally:
        conn.close()


def ensure_checkpoint_row(conn):
    with conn:
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                INSERT INTO supervisor_checkpoints (worker_name, status, updated_at)
                VALUES (%s, 'running', NOW())
                ON CONFLICT (worker_name) DO UPDATE
                SET updated_at = NOW()
                RETURNING *
                """,
                (WORKER_NAME,),
            )
            return dict(cur.fetchone())


def build_distilled_guidance(row):
    fb_type = row["feedback_type"]
    rule_id = row.get("selected_rule_id")
    if fb_type == "GOOD":
        ans = str(row.get("ai_answer") or "").split("Official Rulebook Text")[0]
        short_ans = " ".join(ans.split())[:320]
        if not short_ans:
            return None
        suffix = f" (cited {rule_id})" if rule_id else ""
        return f"Verified GOOD ruling for similar play{suffix}: {short_ans}"

    comment = str(row.get("user_comment") or "").strip()
    suffix = f" (check {rule_id} carefully)" if rule_id else ""
    if comment:
        return f'Past umpire correction [{fb_type}]{suffix}: "{comment}"'
    return f"Previously flagged [{fb_type}] on similar question{suffix}—double-check exact rule citation and exceptions."


def compute_rule_reliability(cur):
    cur.execute(
        """
        SELECT ruleset,
               selected_rule_id,
               SUM(CASE WHEN feedback_type = 'GOOD' THEN 1 ELSE 0 END) AS good_cnt,
               SUM(CASE WHEN feedback_type != 'GOOD' THEN 1 ELSE 0 END) AS bad_cnt
        FROM query_logs
        WHERE feedback_type IN ('GOOD', 'WRONG_RULE', 'WRONG_EXPLANATION', 'WRONG_EXPLANATION,WRONG_RULE', 'OTHER_ISSUE')
          AND selected_rule_id IS NOT NULL
        GROUP BY ruleset, selected_rule_id
        """
    )
    scores = {}
    for r in cur.fetchall():
        good = int(r["good_cnt"] or 0)
        bad = int(r["bad_cnt"] or 0)
        total = good + bad
        reliability = round((good + 1.0) / (total + 2.0), 4)
        scores[f"{r['ruleset']}:{r['selected_rule_id']}"] = {
            "good": good,
            "bad": bad,
            "reliability": reliability,
        }
    return scores


def sync_new_feedback_batch(db_url, enable_training=True):
    """
    Polls Neon from `last_processed_log_id`, processes each new feedback item with
    per-row savepoints, and triggers BERT retraining if enough new ratings arrived.
    """
    conn = psycopg2.connect(db_url)
    try:
        ckpt = ensure_checkpoint_row(conn)
        last_cursor = int(ckpt.get("last_processed_log_id") or 0)
        last_trained_count = int(ckpt.get("trained_row_count") or 0)
        was_interrupted_training = (
            ckpt.get("status") == "training"
            and int(ckpt.get("current_epoch") or 0) < int(ckpt.get("total_epochs") or 0)
        )

        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT id, ruleset, user_question, selected_rule_id, ai_answer, feedback_type, user_comment
                FROM query_logs
                WHERE id > %s
                  AND feedback_type IN ('GOOD', 'WRONG_RULE', 'WRONG_EXPLANATION', 'WRONG_EXPLANATION,WRONG_RULE', 'OTHER_ISSUE')
                  AND length(trim(coalesce(user_question, ''))) > 5
                ORDER BY id ASC
                """,
                (last_cursor,),
            )
            new_rows = cur.fetchall()

        processed_now = 0
        for row in new_rows:
            if shutdown_requested:
                break

            guidance = build_distilled_guidance(row)
            is_pos = row["feedback_type"] == "GOOD"

            with conn:
                with conn.cursor(cursor_factory=RealDictCursor) as cur:
                    if guidance:
                        cur.execute(
                            """
                            INSERT INTO feedback_lessons (
                                source_log_id, ruleset, feedback_type, user_question,
                                flagged_rule_id, umpire_comment, distilled_guidance, is_positive, question_tsv
                            )
                            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, to_tsvector('english', coalesce(%s, '')))
                            ON CONFLICT (source_log_id) DO UPDATE
                            SET feedback_type = EXCLUDED.feedback_type,
                                umpire_comment = EXCLUDED.umpire_comment,
                                distilled_guidance = EXCLUDED.distilled_guidance,
                                is_positive = EXCLUDED.is_positive
                            """,
                            (
                                row["id"],
                                row["ruleset"] or "NCAA",
                                row["feedback_type"],
                                row["user_question"],
                                row["selected_rule_id"],
                                row["user_comment"],
                                guidance,
                                is_pos,
                                row["user_question"],
                            ),
                        )

                    reliability = compute_rule_reliability(cur)
                    cur.execute(
                        """
                        UPDATE supervisor_checkpoints
                        SET last_processed_log_id = %s,
                            rule_reliability_scores = %s::jsonb,
                            status = 'idle',
                            updated_at = NOW()
                        WHERE worker_name = %s
                        """,
                        (row["id"], json.dumps(reliability), WORKER_NAME),
                    )

            last_cursor = int(row["id"])
            processed_now += 1
            print(f"[Daemon] Savepoint committed at log_id={last_cursor} ({row['feedback_type']}).")

        with conn.cursor() as cur:
            cur.execute(
                """
                SELECT count(*) FROM query_logs
                WHERE feedback_type IN ('GOOD', 'WRONG_RULE', 'WRONG_EXPLANATION', 'WRONG_EXPLANATION,WRONG_RULE', 'OTHER_ISSUE')
                  AND length(trim(coalesce(user_question, ''))) > 5
                """
            )
            total_rated = int(cur.fetchone()[0])

    finally:
        conn.close()

    should_train = enable_training and not shutdown_requested and (
        was_interrupted_training
        or (total_rated >= RETRAIN_MIN_TOTAL and (total_rated - last_trained_count) >= RETRAIN_DELTA)
    )

    if should_train:
        reason = "resuming interrupted training run" if was_interrupted_training else f"{total_rated - last_trained_count} new feedback items accumulated"
        print(f"[Daemon] Triggering BERT supervisor training ({reason})...")
        try:
            from train_supervisor import train_model
            train_model(db_url=db_url, resume_if_interrupted=True)
        except ImportError as imp_err:
            print(f"[Daemon] Skipping PyTorch BERT retrain (ML packages not installed yet: {imp_err}). DB lessons & savepoints remain active.")

    return {
        "processed_now": processed_now,
        "last_cursor": last_cursor,
        "total_rated": total_rated,
        "trained": should_train,
    }


def main():
    parser = argparse.ArgumentParser(description="RoboUmp AI Feedback & Savepoint Daemon")
    parser.add_argument("--once", action="store_true", help="Run one sync cycle and exit (great for testing).")
    parser.add_argument("--no-train", action="store_true", help="Sync DB feedback & savepoints without running PyTorch BERT training.")
    args = parser.parse_args()

    db_url = resolve_database_url()
    if not db_url:
        raise SystemExit("ERROR: NETLIFY_DATABASE_URL is not set.")

    print(f"[{datetime.now(timezone.utc).isoformat()}] Starting RoboUmp Feedback Daemon (poll={POLL_INTERVAL_SECONDS}s)...")

    if args.once:
        summary = sync_new_feedback_batch(db_url, enable_training=not args.no_train)
        print("[Daemon] Single cycle complete:", summary)
        return

    try:
        while not shutdown_requested:
            try:
                sync_new_feedback_batch(db_url, enable_training=not args.no_train)
            except Exception as cycle_err:
                print(f"[Daemon] Non-fatal cycle error (will retry in {POLL_INTERVAL_SECONDS}s): {cycle_err}")

            for _ in range(POLL_INTERVAL_SECONDS):
                if shutdown_requested:
                    break
                time.sleep(1)
    finally:
        try:
            update_checkpoint_status(
                db_url,
                status="stopped_cleanly",
                meta={"stopped_at": datetime.now(timezone.utc).isoformat()},
            )
            print("[Daemon] Clean shutdown savepoint recorded in Neon Postgres.")
        except Exception as e:
            print(f"[Daemon] Warning: could not write final stop status: {e}")


if __name__ == "__main__":
    main()
