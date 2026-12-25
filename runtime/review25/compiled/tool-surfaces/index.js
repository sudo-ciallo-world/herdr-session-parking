import { codexInstructions, registerCodexTools } from "./codex.js";
import { claudeInstructions, registerClaudeTools } from "./claude.js";
const TOOL_SURFACES = {
    claude: {
        register: registerClaudeTools,
        instructions: claudeInstructions,
    },
    codex: {
        register: registerCodexTools,
        instructions: codexInstructions,
    },
};
export function getToolSurface(mode) {
    return TOOL_SURFACES[mode];
}
