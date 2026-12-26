# Simple DeepSeek 0.1.4

- **Image search**. Expand **Retrieved pages** to open original images when the source provides public links. Flash can search with an attached image. With Notebook tools or Pro, search by description or public image URL. The existing **Search / Fetch** switch controls these searches.
- **Chat recovery**. If a request fails before a reply or tool activity starts, the draft and attachments stay available for retry. After deleting a turn, editing an `@` reference now changes which library PDF is sent.
- **Notebook editing**. Review independent edits together. Manual changes and new plots stay pending until sent. **Do not send** keeps them out of the next request.
- **Attachments**. Reattach expired files or remove unavailable references while keeping the conversation. File limits include earlier attachments and Notebook plots. Pasting mixed files and screenshots handles duplicate clipboard entries.
- **Web and context**. Independent web requests can run in parallel. Standalone search accepts longer queries. The compression prompt asks the model to preserve mathematical conventions and distinguish proofs, numerical evidence and conjectures.
- **Desktop compatibility**. The plugin uses asynchronous system encryption when available and supports existing encrypted settings. Jupyter connections use [ws 8.23.4](https://github.com/websockets/ws/releases/tag/8.23.4). ZIP extraction uses [fflate 0.8.4](https://github.com/101arrowz/fflate/releases/tag/v0.8.4).

Requires Obsidian Desktop 1.12.7 or later.
