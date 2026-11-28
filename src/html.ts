/** 转义 HTML 特殊字符；所有拼进页面的动态内容都要经过它。 */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, (char) => `&#${char.charCodeAt(0)};`)
}
