# AI data boundaries

Extension-supplied screen context contains bounded resource metadata. Resource tools can return specifications, literal environment values and status. Values in recognized Kubernetes Secret and ConfigMap payloads are masked. Log tools return bounded lines and numeric counters. Logs, metadata and free text may still contain sensitive information. Navigation references come from successful, redacted reads.

Cluster chat saves the requested resource type, API version, kind and a predefined reason for unsupported resource requests with the corresponding answer. Follow-up prompts can include up to six such records from the same chat. These records exclude object names, namespaces, selectors, tool output and raw errors. Starting a new chat clears them with the conversation.

The installed AI CLI and its provider are trusted components. Built-in tools, third-party MCP servers and user/project customizations are disabled for extension requests. Claude uses its native sign-in; known unsafe managed policies are rejected before launch. Organization-managed policy can be refreshed by the CLI after this check and remains under the organization administrator's control.

Dashboard websites run in isolated Electron views without Node access. Website selectors execute only inside that isolated page. Exported settings contain dashboard cards and prompt shortcuts, excluding chat history and authentication settings; recognized credentials embedded in card URLs are removed.
