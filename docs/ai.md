# AI features

All of them only use what the person asking may open. *Ask the wiki* and semantic retrieval stay off
until you set up a model; the settings are in the [configuration reference](configuration.md).

## Retrieval API (RAG)

Other AI applications can use the wiki as their knowledge source: `GET /api/retrieve?q=…` (or
`POST /api/retrieve {"query": …}`) returns the passages that best answer a question, taken only
from pages the caller may open (API token or session; read-only tokens work for both).

```bash
curl -H "Authorization: Bearer wct_…" "https://your-wiki/api/retrieve?q=How+do+I+rotate+the+VPN+certificates&space=IT&limit=5"
```

```json
{"mode": "hybrid", "passages": [{
  "pageId": "…", "title": "VPN guide", "spaceKey": "IT", "spaceName": "IT", "path": ["Infrastructure"],
  "headings": ["Operations", "Certificates"], "blockId": "x1y2z3", "url": "https://your-wiki/pages/…#block-x1y2z3",
  "text": "## Certificates\n\nCertificates expire after 90 days. Rotate them with …", "labels": ["vpn"],
  "updatedAt": "…", "version": 12, "attachment": null, "score": 0.0325, "matchedBy": ["keyword", "semantic"]}]}
```

- **Passages** follow the document's structure: a new one starts at every heading, long sections
  are cut between blocks (~1200 characters), big tables and code blocks between lines (repeating
  the table header / code fence). Each passage is Markdown, knows its heading path and links to
  the block it starts at. The extracted text of attached files (PDF, Word, text, …) adds
  passages of its own (`attachment` says which file). Passages are cut again whenever a page,
  its labels or its attachments change.
- **Ranking**: keyword retrieval (the full-text search picks candidate pages, BM25 picks their
  passages) and, when configured, semantic retrieval (nearest passage vectors) are fused by
  reciprocal rank fusion. `mode`: `auto` (default: hybrid when semantic retrieval is available),
  `hybrid`, `keyword` or `semantic`; `note` explains when semantic retrieval was asked for but
  couldn't run.
- **Parameters**: `space` (keys, comma-separated), `label` (pages with any of them), `limit`
  (default 8, at most 50), `perPage` (passages per page, default 3), `maxChars` (character budget
  for the passage texts).
- **Semantic retrieval** needs `WIKICRAFT_EMBEDDINGS_URL` + `WIKICRAFT_EMBEDDINGS_MODEL` (any
  OpenAI-compatible `/embeddings` endpoint) and the pgvector extension (≥ 0.7; the Docker Compose
  file uses the `pgvector/pgvector` image; elsewhere run `CREATE EXTENSION vector;` once as a
  superuser). A background worker embeds every passage, then only passages whose text changed;
  vectors are stored as `halfvec` with an HNSW index, and changing the model embeds everything
  again. Page text goes to the embeddings API, so pick a local model (Ollama) if it must stay
  in-house. Admin → Overview shows progress and errors.
- Keeping an external vector store in sync instead? Export spaces as Markdown
  (`POST /spaces/{key}/export`) and follow the webhooks. Content copied out of the wiki no longer
  follows its permissions, though; the retrieval API does.

## AI assistants (MCP)

Create a personal API token (profile menu → *Profile, API tokens & AI*) and point any MCP client
at `https://your-wiki/api/mcp`:

```bash
claude mcp add --transport http wikicraft https://your-wiki/api/mcp --header "Authorization: Bearer wct_…"
```

Tools: `retrieve` (the passages that best answer a question, with URLs to cite), `search`, `query_pages` (CQL), `get_page` (Markdown), `list_spaces`, `list_children`,
`recent_changes`, `create_page`, `update_page`, `append_to_page`, `add_comment`. Every call runs
through the same authorization checks as the UI. Give an assistant that should only read a
**read-only** token (`{"scope": "read"}` when creating it): the writing tools then refuse.

## Ask the wiki

With a model set up, the search page offers *Ask the wiki*: the question goes through the
retrieval above (hybrid when embeddings are configured), the best passages are sent to the
model, and the answer comes back with numbered citations linking to the exact sections. Only
pages the asker can open are ever sent; page text is passed as data, not instructions. Questions
are rate limited per person (20 per 10 minutes).

The model can be Claude or any model behind an OpenAI-compatible chat API, also one running in
your own network, so that no page text leaves it:

```sh
# Claude
WIKICRAFT_AI_API_KEY=sk-ant-…

# a model in your own network (Ollama, vLLM, llama.cpp's server, LM Studio, LocalAI)
WIKICRAFT_AI_PROVIDER=openai-compatible
WIKICRAFT_AI_BASE_URL=http://ollama:11434/v1
WIKICRAFT_AI_MODEL=llama3.1

# another hosted service with an OpenAI-compatible API
WIKICRAFT_AI_PROVIDER=openai-compatible
WIKICRAFT_AI_BASE_URL=https://…/v1
WIKICRAFT_AI_MODEL=…
WIKICRAFT_AI_API_KEY=…
```

Up to 24,000 characters of excerpts go with each question, so give a local model room for them:
Ollama's default context can be shorter and cuts longer prompts without a word (e.g.
`OLLAMA_CONTEXT_LENGTH=16384`). Reasoning that some models write before their answer
(`<think>…</think>`) is left out. *Administration → Overview → System* shows which model answers
and whether it runs in your own network.
