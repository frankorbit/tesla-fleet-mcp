import { escapeHtml } from './html.js'

/**
 * /guide：给车主看的接入步骤页。所有地址都由当前部署的配置生成，换域名不用改文案。
 * 演示视频可选：只有服务器上放了视频文件才显示（视频不进公开仓库）。
 */
export interface GuideOptions {
  publicBaseUrl: string
  virtualKeyUrl?: string | undefined
  inviteRequired: boolean
  hasVideo: boolean
}

export function guidePage(options: GuideOptions): string {
  const login = `${options.publicBaseUrl}/auth/login`
  const mcp = `${options.publicBaseUrl}/mcp`
  const disconnect = `${options.publicBaseUrl}/auth/disconnect`
  const link = (url: string) => `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`
  const code = (text: string) => `<code>${escapeHtml(text)}</code>`
  const video = options.hasVideo
    ? `<section class="card">
  <h2>效果演示</h2>
  <p class="muted">在 Today 里回放一段行程：轨迹、车速、电量和全程汇总。</p>
  <video src="/guide/demo.mp4" controls playsinline muted preload="metadata"></video>
</section>`
    : ''
  // 现在大多数车主用手机钥匙：手机钥匙在车旁时 App 里确认即可，钥匙卡只是备用路径。
  const keyStep = options.virtualKeyUrl
    ? `<div class="tip"><strong>手机就是车钥匙？在 App 里点确认就完成了，不用刷卡。</strong>
    <ol>
      <li>拿着这部手机走到车旁，打开蓝牙。</li>
      <li>用手机打开 ${link(options.virtualKeyUrl)}，跳到特斯拉 App 后点确认。</li>
    </ol></div>
    <p class="muted">没有设置手机钥匙？同样打开上面的链接，然后按车机屏幕提示把钥匙卡放到中控台刷一下。</p>
    <p class="muted">验证：车机「控制 → 锁」的钥匙列表里出现新钥匙，就说明配对成功。</p>`
    : '<p class="muted">这台服务没有开启控车，不需要配对。</p>'

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>特斯拉 AI 助手接入指南</title>
<style>
:root{--bg:#f6f7f9;--card:#fff;--text:#111;--muted:#667085;--line:#e4e7ec;--accent:#16a34a;--code:#f2f4f7}
@media (prefers-color-scheme:dark){:root{--bg:#0b0f14;--card:#141a21;--text:#e8edf2;--muted:#98a2b3;--line:#253041;--accent:#22c55e;--code:#1d2632}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;line-height:1.65}
main{max-width:640px;margin:0 auto;padding:32px 16px 64px}
h1{font-size:26px;margin:0 0 8px}
h2{font-size:18px;margin:0 0 8px}
.lead{color:var(--muted);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:18px 18px 8px;margin:0 0 16px}
.step{display:flex;gap:12px;align-items:baseline}
.num{flex:none;width:26px;height:26px;border-radius:50%;background:var(--accent);color:#fff;font-weight:700;display:inline-flex;align-items:center;justify-content:center;font-size:14px}
ol{padding-left:20px;margin:8px 0 12px}
li{margin:4px 0}
code{word-break:break-all;background:var(--code);padding:2px 6px;border-radius:6px;font-size:14px}
a{color:var(--accent);word-break:break-all}
.muted{color:var(--muted);font-size:14px}
.tag{display:inline-block;font-size:12px;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:0 8px;margin-left:6px}
video{width:100%;max-height:70vh;border-radius:12px;background:#000;margin:4px 0 12px}
.tip{border:1px solid var(--accent);background:color-mix(in srgb,var(--accent) 10%,transparent);border-radius:10px;padding:10px 12px;margin:8px 0 10px}
.tip ol{margin:6px 0 2px}
dt{font-weight:600;margin-top:10px}
dd{margin:2px 0 0;color:var(--muted)}
</style></head><body><main>
<h1>用 AI 管理你的特斯拉</h1>
<p class="lead">接入后可以在 Today 等 AI 助手里查看车况、控制车辆、回看行程和充电记录。每个人只能看到和控制自己的车。</p>
${video}
<section class="card">
  <h2 class="step"><span class="num">1</span>授权，拿到个人 Key<span class="tag">1 分钟</span></h2>
  <ol>
    <li>打开 ${link(login)}${options.inviteRequired ? '，输入邀请码' : ''}。</li>
    <li>点「去特斯拉授权」，登录<strong>你自己的</strong>特斯拉账号并同意。</li>
    <li>成功页会显示 ${code('tfm_')} 开头的个人 Key，立刻复制保存。它只显示这一次，不要发给别人。</li>
  </ol>
</section>
<section class="card">
  <h2 class="step"><span class="num">2</span>接入 Today<span class="tag">1 分钟</span></h2>
  <ol>
    <li>在 Today 的连接器设置里添加自定义连接器。</li>
    <li>地址填 ${code(mcp)}。</li>
    <li>认证方式选 Bearer token，粘贴个人 Key，保存。</li>
    <li>问一句「我的车现在电量多少」，能答上来就接好了。</li>
  </ol>
  <p class="muted">做完这两步就能查看车况：电量、续航、位置、胎压、门窗、软件版本等。</p>
</section>
<section class="card">
  <h2 class="step"><span class="num">3</span>配对虚拟钥匙<span class="tag">控车、记行程才需要</span></h2>
  ${keyStep}
  <p class="muted">配对后可以开空调、锁车解锁、开后备箱、调充电上限等。解锁这类高风险操作，AI 会先问你确认。</p>
</section>
<section class="card">
  <h2 class="step"><span class="num">4</span>开通行程记录<span class="tag">一次即可</span></h2>
  <ol>
    <li>在 Today 的<strong>普通对话</strong>里说「开通行程记录」，确认时点同意（定时任务里不行）。</li>
    <li>之后每次开车、充电都会自动记录，可以问「我最近的行程」「上次充电充了多少」。</li>
  </ol>
  <p class="muted">只记录开通之后的行程。车休眠时配置会在下次醒来时生效。</p>
</section>
<section class="card">
  <h2>常见问题</h2>
  <dl>
    <dt>重新授权会换 Key 吗？</dt>
    <dd>不会，原来的 Key 一直有效。只有在登录页勾选「生成新的个人 Key」才会换。</dd>
    <dt>Key 丢了怎么办？</dt>
    <dd>到登录页勾选「生成新的个人 Key」再授权一次，把新 Key 填进 Today。</dd>
    <dt>不想用了怎么办？</dt>
    <dd>打开 ${link(disconnect)} 输入 Key 断开，你的授权和行程记录会全部删除；也可以在车机钥匙列表里删掉那把虚拟钥匙。</dd>
  </dl>
</section>
<p class="muted">本服务与特斯拉公司无关，不是官方产品。</p>
</main></body></html>`
}
