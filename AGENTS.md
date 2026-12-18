# AGENTS.md — StageDeckInteract Coding & Operation Rules

When working on or operating **StageDeckInteract**, read `public/llms.txt` for the complete API & slide schema specification.

## Quick Rules for AI Agents
1. **API-First for Deck Authoring**: Use `POST /api/admin/deck-edit` (`resetBlank`, `batchSlides`, `upsert`, `delete`, `move`, `setBranches`, `updateConfig`) rather than manually driving DOM forms.
2. **Test Safety**: Always run `npm test` after modifying `src/` or `public/` files.
3. **Dual-Store Parity**: Any new room or deck operation in `src/store.mjs` MUST be implemented in both `MemoryRoomStore` and `UpstashRedisRoomStore`.
4. **No External Heavy Dependencies**: Keep `public/admin.html`, `public/index.html`, `public/mobile.html`, and `public/remote.html` lightweight and self-contained.
5. **Protected HTML Hooks**: Preserve element IDs verified by `scripts/test-suite.mjs` (`pvInlineEditBtn`, `deckTreeView`, `adminBranchBar`, `adminVoiceBtn`, `voiceBtn`, `branchCard`).
