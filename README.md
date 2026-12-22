# english-mcp

A personal MCP server that remembers English mistakes and vocabulary, and decides what to practice next. Built to run on Railway and be used from Claude as a custom connector.

Say "I want to practice" and Claude does the rest.

## Tools

| Tool | What it does |
| --- | --- |
| `start_practice` | Returns what is due, or suggests a conversation when fewer than 3 items are due |
| `record_answer` | Saves an attempt and sets the next review |
| `save_items` | Adds mistakes or vocabulary; repeats add 1 to the counter |
| `list_items` | Lists or searches mistakes and words by text, type, due, mastered; or shows one with its history |
| `update_item`, `delete_item` | Fix or remove an item |
| `get_progress` | Totals, common mistakes, mastered items, practice days |

## Data

- `items`: mistakes and vocabulary, with the rule, times made and next review date.
- `attempts`: every practice try, linked to its item.

## Review rules

- New item: due tomorrow. Wrong answer: back tomorrow.
- Right answers in a row: next review in 2, 5, then 30 days.
- 3 right answers in a row on different days = mastered. Only the first try each day moves an item forward.
- Making the mistake again resets it, even if it was mastered.

## Deploy on Railway

1. New Project → Deploy from GitHub repo → pick this repo.
2. In the same project: New → Database → PostgreSQL.
3. In the web service's **Variables**:
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`
   - `MCP_SECRET` = a long random string (keep it private)
   - `TIMEZONE` = optional, default `America/Mexico_City`
4. In **Settings → Networking**, click **Generate Domain**.
5. Make sure **Serverless** is **off**.

Connector URL: `https://<your-domain>/mcp/<MCP_SECRET>`. Anyone with it can read and change your data, so don't share it.

## Tests

Needs an empty throwaway Postgres database (the tests erase its data):

```
TEST_DATABASE_URL=postgres://... npm test
```
