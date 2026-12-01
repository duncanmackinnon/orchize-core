import type {
  ExternalToolCatalogSnapshot,
  ExternalToolDescriptor,
  ToolRequest,
  ToolResult
} from "@orchize/contracts";

export class ExternalToolCatalog {
  constructor(private readonly tools = defaultExternalTools()) {}

  snapshot(): ExternalToolCatalogSnapshot {
    return {
      tools: this.tools,
      updatedAt: new Date().toISOString()
    };
  }

  execute(request: ToolRequest): ToolResult {
    const action = String(request.args.action ?? "list");
    const toolId =
      typeof request.args.toolId === "string"
        ? request.args.toolId
        : undefined;
    const intent =
      typeof request.args.intent === "string" ? request.args.intent : "";
    const selected = toolId
      ? this.tools.filter((tool) => tool.id === toolId)
      : this.tools.filter((tool) =>
          intent
            ? `${tool.name} ${tool.description} ${tool.categories.join(" ")} ${tool.capabilities.join(" ")}`
                .toLowerCase()
                .includes(intent.toLowerCase())
            : true
        );
    return {
      requestId: request.id,
      taskId: request.taskId,
      ok: true,
      output: JSON.stringify(
        {
          action,
          intent,
          tools: selected,
          policy:
            "This tool is a catalog/planning surface only. Any command with network, package-install, file-write, or external-browser side effects must be requested as a separate approved tool action."
        },
        null,
        2
      ),
      metadata: {
        toolIds: selected.map((tool) => tool.id),
        count: selected.length
      }
    };
  }
}

function defaultExternalTools(): ExternalToolDescriptor[] {
  return [
    {
      id: "ui-ux-pro-max",
      name: "UI UX Pro Max",
      kind: "codex_skill",
      homepage: "https://github.com/nextlevelbuilder/ui-ux-pro-max-skill",
      description:
        "Installed Codex skills for design systems, UI styling, brand, banners, and slides. Useful for generating design direction before code.",
      status: "installed",
      categories: ["ui", "ux", "design-system", "brand", "shadcn", "tailwind"],
      capabilities: [
        "design-system-brief",
        "design-token-planning",
        "ui-style-guidance",
        "brand-guidance",
        "presentation-design"
      ],
      allowedActions: [
        "inspect_guidance",
        "generate_design_brief",
        "plan_design_tokens",
        "plan_shadcn_ui"
      ],
      requiresNetwork: false,
      notes: [
        "Installed as Codex skills: design, design-system, ui-styling, brand, banner-design, slides.",
        "Restart Codex to make newly installed skills available in future turns.",
        "Use as a planning/intelligence layer before writing UI code."
      ]
    },
    {
      id: "shadcn-mcp",
      name: "shadcn/ui MCP",
      kind: "mcp_server",
      homepage: "https://ui.shadcn.com/docs/mcp",
      description:
        "MCP server for browsing, searching, and installing shadcn-compatible registry components.",
      status: "manual_setup_required",
      categories: ["ui", "components", "registry", "mcp", "shadcn"],
      capabilities: [
        "browse_components",
        "search_registries",
        "install_components",
        "use_private_registries"
      ],
      allowedActions: ["browse", "search", "plan_install", "install_after_approval"],
      requiresNetwork: true,
      commands: [
        {
          executable: "npx",
          args: ["shadcn@latest", "mcp"],
          requiresApproval: true,
          sideEffects: ["network", "execute"],
          description: "Run the shadcn MCP server."
        },
        {
          executable: "npx",
          args: ["shadcn@latest", "add", "<component>"],
          requiresApproval: true,
          sideEffects: ["network", "execute", "write_workspace"],
          description: "Install a shadcn component into the active project."
        }
      ],
      mcpConfigToml:
        '[mcp_servers.shadcn]\ncommand = "npx"\nargs = ["shadcn@latest", "mcp"]',
      notes: [
        "Codex config must be edited manually or by explicit user approval because ~/.codex/config.toml can contain sensitive settings.",
        "Project registries are configured through components.json."
      ]
    },
    {
      id: "twenty-first-registry",
      name: "21st Registry / Magic MCP",
      kind: "component_registry",
      homepage: "https://21st.dev/mcp",
      description:
        "Component inspiration/search and registry workflow for using published components instead of inventing UI from scratch.",
      status: "requires_api_key",
      categories: ["ui", "components", "registry", "inspiration", "icons"],
      capabilities: [
        "inspiration_search",
        "svg_icon_search",
        "component_library_install",
        "private_component_libraries"
      ],
      allowedActions: ["search", "plan_install", "install_after_approval"],
      requiresNetwork: true,
      requiredSecrets: ["API_KEY_21ST"],
      commands: [
        {
          executable: "npx",
          args: ["@21st-dev/registry", "add", "@scope/component?api_key=$API_KEY_21ST"],
          env: ["API_KEY_21ST"],
          requiresApproval: true,
          sideEffects: ["network", "execute", "write_workspace", "credentials"],
          description:
            "Install a published 21st component from a personal/team library."
        }
      ],
      notes: [
        "The public 21st MCP page describes tools and registry workflows, but the rendered docs did not expose a reliable Codex MCP command.",
        "Use the registry CLI command only after the user supplies the exact component/library scope and API key."
      ]
    },
    {
      id: "google-stitch",
      name: "Google Stitch",
      kind: "web_app",
      homepage: "https://stitch.withgoogle.com/",
      description:
        "External AI design app for generating UI concepts. Treat as human-in-the-loop design inspiration until a documented API/MCP surface is available.",
      status: "manual_setup_required",
      categories: ["ui", "design", "prototype", "inspiration"],
      capabilities: ["design_inspiration", "visual_direction", "human_review"],
      allowedActions: ["open_for_human_review", "summarize_exported_design"],
      requiresNetwork: true,
      notes: [
        "No public CLI or MCP command was available from the provided page in the rendered docs.",
        "Do not send repository or confidential context to Stitch without explicit external-network approval."
      ]
    }
  ];
}
