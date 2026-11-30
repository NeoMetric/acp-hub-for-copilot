# Proposed VS Code API typings

These four files are copied unchanged from microsoft/vscode at tag `1.148.0`:

`https://raw.githubusercontent.com/microsoft/vscode/1.148.0/src/vscode-dts/<file>`

- `vscode.proposed.chatSessionsProvider.d.ts`
- `vscode.proposed.chatParticipantPrivate.d.ts`
- `vscode.proposed.chatParticipantAdditions.d.ts`
- `vscode.proposed.chatProvider.d.ts`

Never edit them by hand. To move to another VS Code version, download the same files at that tag.
They are excluded from lint for that reason.

## Facts the Agent Runs view relies on

- `ChatRequest.permissionLevel` is `readonly permissionLevel?: string`. Its documented values are
  `'autoApprove'` (auto-approve all tool calls) and `'autopilot'` (everything `autoApprove` does,
  and continues until the task is done). Both mean "approve everything". An absent value is the
  normal level.
- `ChatRequest.tools` is a `Map<LanguageModelToolInformation, boolean>`: the key is the tool, and
  the value says whether it is enabled for the request.
- `ChatResponseThinkingProgressPart` exists (`chatParticipantAdditions`).
