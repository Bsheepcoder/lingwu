/**
 * 内置 Agent 的专属标识。
 *
 * 图标使用内联 SVG data URL，随 AgentAdapter 自己声明；面板只负责安全展示，
 * 不按 Agent id 写分支。新增 Agent 时由适配器携带自己的图标即可。
 */

export type AgentIconDataUrl = `data:image/svg+xml;charset=utf-8,${string}`;

const AGENT_ICON_PREFIX = "data:image/svg+xml;charset=utf-8,";
const MAX_AGENT_ICON_CHARS = 16_384;

export function isAgentIconDataUrl(value: unknown): value is AgentIconDataUrl {
  return (
    typeof value === "string" &&
    value.startsWith(AGENT_ICON_PREFIX) &&
    value.length <= MAX_AGENT_ICON_CHARS
  );
}

function svgDataUrl(markup: string): AgentIconDataUrl {
  const compact = markup.replace(/\s+/g, " ").trim();
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(compact)}`;
}

/** DeepSeek Harness：深蓝底上的「D」与电路节点，表达只读接入与桥接。 */
export const DEEPSEEK_HARNESS_ICON = svgDataUrl(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
  <defs>
    <linearGradient id="dsh-bg" x1="8" y1="4" x2="42" y2="45" gradientUnits="userSpaceOnUse">
      <stop stop-color="#5B7CFF"/>
      <stop offset="1" stop-color="#2542B4"/>
    </linearGradient>
  </defs>
  <rect width="48" height="48" rx="14" fill="url(#dsh-bg)"/>
  <rect x=".75" y=".75" width="46.5" height="46.5" rx="13.25" fill="none" stroke="#fff" stroke-opacity=".2" stroke-width="1.5"/>
  <path d="M13.5 14.5h7.2c7.3 0 13.3 4.2 13.3 9.5s-6 9.5-13.3 9.5h-7.2v-19Z" fill="#fff" fill-opacity=".08" stroke="#fff" stroke-width="3.1" stroke-linejoin="round"/>
  <path d="M13.5 24h10.2" stroke="#fff" stroke-width="3.1" stroke-linecap="round"/>
  <circle cx="35" cy="14.5" r="3.4" fill="#BFD0FF"/>
  <path d="M35 17.9v4.1" stroke="#BFD0FF" stroke-width="2" stroke-linecap="round"/>
  <circle cx="35" cy="23.2" r="1.5" fill="#fff"/>
</svg>`);

/** Codex：石墨底上的终端提示符，强调它对编码会话的只读观察。 */
export const CODEX_ICON = svgDataUrl(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
  <defs>
    <linearGradient id="codex-bg" x1="7" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
      <stop stop-color="#343B47"/>
      <stop offset="1" stop-color="#11151C"/>
    </linearGradient>
  </defs>
  <rect width="48" height="48" rx="14" fill="url(#codex-bg)"/>
  <rect x=".75" y=".75" width="46.5" height="46.5" rx="13.25" fill="none" stroke="#fff" stroke-opacity=".24" stroke-width="1.5"/>
  <path d="M13 16.5 20.5 24 13 31.5" fill="none" stroke="#F8F4E8" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M25.5 31.5h9.5" stroke="#78E0BA" stroke-width="3.4" stroke-linecap="round"/>
  <path d="M27 16.5h8" stroke="#F8F4E8" stroke-opacity=".35" stroke-width="2.4" stroke-linecap="round"/>
</svg>`);

/** open-vetta：暖铜底上的「V」与信号节点，表达由 Agent 侧主动上报。 */
export const OPEN_VETTA_ICON = svgDataUrl(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">
  <defs>
    <linearGradient id="vetta-bg" x1="7" y1="4" x2="42" y2="44" gradientUnits="userSpaceOnUse">
      <stop stop-color="#F2B25D"/>
      <stop offset="1" stop-color="#BF672A"/>
    </linearGradient>
  </defs>
  <rect width="48" height="48" rx="14" fill="url(#vetta-bg)"/>
  <rect x=".75" y=".75" width="46.5" height="46.5" rx="13.25" fill="none" stroke="#fff" stroke-opacity=".22" stroke-width="1.5"/>
  <path d="M12.5 16.5 24 34l11.5-17.5" fill="none" stroke="#fff" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M19 16.5h10" stroke="#FFE4C1" stroke-opacity=".7" stroke-width="2.4" stroke-linecap="round"/>
  <circle cx="24" cy="12.5" r="2.8" fill="#FFE9CE"/>
  <circle cx="13" cy="12.5" r="1.8" fill="#FFE9CE" fill-opacity=".58"/>
  <circle cx="35" cy="12.5" r="1.8" fill="#FFE9CE" fill-opacity=".58"/>
</svg>`);
