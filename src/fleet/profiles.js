export const templates = {
    general: { name: "General maintenance", tools: ["node"], description: "JavaScript maintenance and regression checks.", keywords: [] },
    web: { name: "Web development", tools: ["node", "python", "chromium"], description: "Frontend, browser and API work.",
        keywords: ["browser", "chromium", "frontend", "css", "html", "react", "playwright", "ui"] },
    mobile: { name: "Mobile development", tools: ["node", "java"], description: "React Native and Java tooling. Android SDK and iOS tooling are separate.",
        keywords: ["android", "ios", "react native", "expo", "mobile", "gradle", "kotlin", "swift"] }
};

export const toolNames = {
    node: "Node.js", python: "Python", go: "Go", java: "Java", chromium: "Chromium",
    rust: "Rust & Cargo", cpp: "C/C++ build tools", ruby: "Ruby", php: "PHP CLI",
    sqlite: "SQLite", postgres: "PostgreSQL client", redis: "Redis CLI", jq: "jq"
};
export const agentNames = { fixture: "Fixture replay", codex: "Codex", claude: "Claude Code", openrouter: "OpenRouter API", opencode: "OpenCode" };
export const accountNames = { codex: "OpenAI (Codex)", claude: "Anthropic (Claude Code)", openrouter: "OpenRouter" };
export function accountType(agent) {
    return agent === "opencode" ? "openrouter" : agent;
}

export function composeFor(node, url, code, workerKey = false) {
    return `name: jai-node-${node.id}
services:
  worker:
    build:
      context: .
      dockerfile: Dockerfile.worker
      args:
        JAI_TOOLS: ${JSON.stringify(node.tools.join(" "))}
        JAI_AGENT: ${JSON.stringify(node.agent)}
    init: true
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop: [ALL]
    environment:
      JAI_PANEL_URL: ${JSON.stringify(url)}
      JAI_NODE_ID: ${JSON.stringify(node.id)}
      JAI_PAIRING_CODE: ${JSON.stringify(code)}
      JAI_NODE_LIVE: "1"${workerKey ? '\n      OPENROUTER_API_KEY: "${OPENROUTER_API_KEY:?Set OPENROUTER_API_KEY on the worker host}"' : ""}
      JAI_RUNTIME_ROOT: /app/var
      JAI_WORKSPACE_ROOT: /app/var/workspaces
      JAI_MIRROR_PATH: /app/var/mirror
    volumes:
      - worker-data:/app/var
volumes:
  worker-data:
`;
}
