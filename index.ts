// OpenCode calls every exported function as a plugin, so export only the plugin itself.
import { createMindPlugin } from "./src/plugin.ts"

export const MindPlugin = createMindPlugin()
