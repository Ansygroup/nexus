# EXCERPT: A2A `specification/a2a.proto`

- **Source:** https://github.com/a2aproject/A2A/blob/main/specification/a2a.proto (raw: https://raw.githubusercontent.com/a2aproject/A2A/main/specification/a2a.proto)
- **Licence:** Apache-2.0 (Linux Foundation A2A project). Copyright belongs to the A2A project authors.
- **Fetched by Ansy on 2026-11-30** and pasted into chat as data.
- **This is an EXCERPT, not the full file.** It keeps only the messages NEXUS maps: TaskState, AgentInterface, AgentCard, AgentProvider, AgentCapabilities, AgentExtension, AgentSkill, AgentCardSignature and SecurityRequirement. Each excerpted block was copied from the pasted text **unmodified**: comments and field numbers are kept, and the indentation follows the paste. Left out: the service/RPC definitions, Task, Message, Part, Artifact, the events, the security-scheme detail messages, OAuth flows, and request/response messages.
- The file header says `syntax = "proto3"; package lf.a2a.v1;`.
- **JSON naming:** proto3 JSON uses lowerCamelCase field names, so `supported_interfaces` becomes `supportedInterfaces`. This matches the official spec page (00_SOURCES row 11).

```proto
// Defines the possible lifecycle states of a `Task`.
enum TaskState {
 // The task is in an unknown or indeterminate state.
 TASK_STATE_UNSPECIFIED = 0;
 // Indicates that a task has been successfully submitted and acknowledged.
 TASK_STATE_SUBMITTED = 1;
 // Indicates that a task is actively being processed by the agent.
 TASK_STATE_WORKING = 2;
 // Indicates that a task has finished successfully. This is a terminal state.
 TASK_STATE_COMPLETED = 3;
 // Indicates that a task has finished with an error. This is a terminal state.
 TASK_STATE_FAILED = 4;
 // Indicates that a task was canceled before completion. This is a terminal state.
 TASK_STATE_CANCELED = 5;
 // Indicates that the agent requires additional user input to proceed. This is an interrupted state.
 TASK_STATE_INPUT_REQUIRED = 6;
 // Indicates that the agent has decided to not perform the task.
 // This may be done during initial task creation or later once an agent
 // has determined it can't or won't proceed. This is a terminal state.
 TASK_STATE_REJECTED = 7;
 // Indicates that authentication is required to proceed. This is an interrupted state.
 TASK_STATE_AUTH_REQUIRED = 8;
}

// Declares a combination of a target URL, transport and protocol version for interacting with the agent.
// This allows agents to expose the same functionality over multiple protocol binding mechanisms.
message AgentInterface {
 // The URL or address where this interface is available. For HTTP-based transports, must be a valid absolute
 // HTTPS URL in production. For gRPC, the address should be in the format "hostname:port".
 // Example: "https://api.example.com/a2a/v1", "grpc.example.com:443"
 string url = 1 [(google.api.field_behavior) = REQUIRED];
 // The protocol binding supported at this URL. This is an open form string, to be
 // easily extended for other protocol bindings. The core ones officially
 // supported are `JSONRPC`, `GRPC` and `HTTP+JSON`.
 string protocol_binding = 2 [(google.api.field_behavior) = REQUIRED];
 // Optional. An opaque string used for routing requests to a specific agent
 // or tenant when multiple agents are served behind a single A2A endpoint.
 // When set, clients MUST include this value in the `tenant` field of all
 // request messages sent to this interface. The server is responsible for
 // interpreting the value and routing requests accordingly; the protocol
 // does not define its format or semantics.
 string tenant = 3;
 // The version of the A2A protocol this interface exposes.
 // Use the latest supported minor version per major version.
 // Examples: "0.3", "1.0"
 string protocol_version = 4 [(google.api.field_behavior) = REQUIRED];
}

// A self-describing manifest for an agent. It provides essential
// metadata including the agent's identity, capabilities, skills, supported
// communication methods, and security requirements.
// Next ID: 20
message AgentCard {
 // A human readable name for the agent.
 // Example: "Recipe Agent"
 string name = 1 [(google.api.field_behavior) = REQUIRED];
 // A human-readable description of the agent, assisting users and other agents
 // in understanding its purpose.
 // Example: "Agent that helps users with recipes and cooking."
 string description = 2 [(google.api.field_behavior) = REQUIRED];
 // Ordered list of supported interfaces. The first entry is preferred.
 repeated AgentInterface supported_interfaces = 3 [(google.api.field_behavior) = REQUIRED];
 // The service provider of the agent.
 AgentProvider provider = 4;
 // The version of the agent.
 // Example: "1.0.0"
 string version = 5 [(google.api.field_behavior) = REQUIRED];
 // A URL providing additional documentation about the agent.
 optional string documentation_url = 6;
 // A2A Capability set supported by the agent.
 AgentCapabilities capabilities = 7 [(google.api.field_behavior) = REQUIRED];
 // The security scheme details used for authenticating with this agent.
 map<string, SecurityScheme> security_schemes = 8;
 // Security requirements for contacting the agent.
 repeated SecurityRequirement security_requirements = 9;
 // protolint:enable REPEATED_FIELD_NAMES_PLURALIZED
 // The set of interaction modes that the agent supports across all skills.
 // This can be overridden per skill. Defined as media types.
 repeated string default_input_modes = 10 [(google.api.field_behavior) = REQUIRED];
 // The media types supported as outputs from this agent.
 repeated string default_output_modes = 11 [(google.api.field_behavior) = REQUIRED];
 // Skills represent the abilities of an agent.
 // It is largely a descriptive concept but represents a more focused set of behaviors that the
 // agent is likely to succeed at.
 repeated AgentSkill skills = 12 [(google.api.field_behavior) = REQUIRED];
 // JSON Web Signatures computed for this `AgentCard`.
 repeated AgentCardSignature signatures = 13;
 // Optional. A URL to an icon for the agent.
 optional string icon_url = 14;
}

// Represents the service provider of an agent.
message AgentProvider {
 // A URL for the agent provider's website or relevant documentation.
 // Example: "https://ai.google.dev"
 string url = 1 [(google.api.field_behavior) = REQUIRED];
 // The name of the agent provider's organization.
 // Example: "Google"
 string organization = 2 [(google.api.field_behavior) = REQUIRED];
}

// Defines optional capabilities supported by an agent.
message AgentCapabilities {
 // Indicates if the agent supports streaming responses.
 optional bool streaming = 1;
 // Indicates if the agent supports sending push notifications for asynchronous task updates.
 optional bool push_notifications = 2;
 // A list of protocol extensions supported by the agent.
 repeated AgentExtension extensions = 3;
 // Indicates if the agent supports providing an extended agent card when authenticated.
 optional bool extended_agent_card = 4;
}

// A declaration of a protocol extension supported by an Agent.
message AgentExtension {
 // The unique URI identifying the extension.
 string uri = 1;
 // A human-readable description of how this agent uses the extension.
 string description = 2;
 // If true, the client must understand and comply with the extension's requirements.
 bool required = 3;
 // Optional. Extension-specific configuration parameters.
 google.protobuf.Struct params = 4;
}

// Represents a distinct capability or function that an agent can perform.
message AgentSkill {
 // A unique identifier for the agent's skill.
 string id = 1 [(google.api.field_behavior) = REQUIRED];
 // A human-readable name for the skill.
 string name = 2 [(google.api.field_behavior) = REQUIRED];
 // A detailed description of the skill.
 string description = 3 [(google.api.field_behavior) = REQUIRED];
 // A set of keywords describing the skill's capabilities.
 repeated string tags = 4 [(google.api.field_behavior) = REQUIRED];
 // Example prompts or scenarios that this skill can handle.
 repeated string examples = 5;
 // The set of supported input media types for this skill, overriding the agent's defaults.
 repeated string input_modes = 6;
 // The set of supported output media types for this skill, overriding the agent's defaults.
 repeated string output_modes = 7;
 // Security schemes necessary for this skill.
 repeated SecurityRequirement security_requirements = 8;
}

// AgentCardSignature represents a JWS signature of an AgentCard.
// This follows the JSON format of an RFC 7515 JSON Web Signature (JWS).
message AgentCardSignature {
 // (-- api-linter: core::0140::reserved-words=disabled
 // aip.dev/not-precedent: Backwards compatibility --)
 // Required. The protected JWS header for the signature. This is always a
 // base64url-encoded JSON object.
 string protected = 1 [(google.api.field_behavior) = REQUIRED];
 // Required. The computed signature, base64url-encoded.
 string signature = 2 [(google.api.field_behavior) = REQUIRED];
 // The unprotected JWS header values.
 google.protobuf.Struct header = 3;
}

// Defines the security requirements for an agent.
message SecurityRequirement {
 // A map of security schemes to the required scopes.
 map<string, StringList> schemes = 1;
}
```

Also noted from the same file (paraphrased, not quoted):
- `SecurityScheme` is a oneof of `api_key_security_scheme`, `http_auth_security_scheme`, `oauth2_security_scheme`, `open_id_connect_security_scheme` and `mtls_security_scheme`, based on the OpenAPI 3.2 Security Scheme Object.
- The OAuth `implicit` and `password` flows are marked deprecated.
- The service defines `GetExtendedAgentCard` at `GET /extendedAgentCard`.
- Task RPCs: `SendMessage` (`POST /message:send`), `SendStreamingMessage`, `GetTask`, `ListTasks`, `CancelTask` and `SubscribeToTask`. Each has a `/{tenant}/...` binding.
