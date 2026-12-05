# pipa macOS App 设计规范

视觉基调沿用 NSH Gallery（`examples/gallery` + `examples/nsh-gallery-ui`）：石墨暗色（`#16191f`）与纸白亮色（`#f6f6f9`）双外观、清晰的一点硬边与沉降/浮起层级、等宽与 `tabular-nums` 数值对齐、以及克制的柑橘强调色（`#c4ec6a` / `#c6ef6a`）。所有演示与业务页面均只使用 `src/ui/` 暴露的语义组件与 `src/theme.json` token，禁止在表现层出现裸 hex 颜色、文本字符图标或直接使用 `nsh/base` 控件。

## 平台与密度

- **目标平台**：macOS 14+ 原生 AppKit 桌面窗口与菜单栏（`platform.desktop`），最小建议窗口 `880 × 600`，默认 `1160 × 740`。
- **尺寸刻度**：
  - 侧栏宽度：`232 pt`；窗口隐藏式标题栏高度：`44 pt`（左端避让 macOS 红黄绿交通灯）。
  - 按钮高度：`small 24 pt` / `regular 28 pt` / `large 34 pt`。
  - 输入框与 `Select` 触发器高度：`32 pt`，圆角 `radius-control`（`7 pt`）。
  - 卡片圆角：`radius-card`（`12 pt`），内嵌面板圆角：`radius`（`10 pt`）。
  - 侧栏列表行：`28 pt`；表格/设置行：`36–40 pt`。

## 颜色与材质

- 所有颜色读取自 `src/theme.json`（`colors.*`、`tints.*`）与 `src/finishes.json`（`finish.*`）：
  - 页面底：`colors.background`；卡片：`colors.surface`；内嵌槽：`colors.inset`；输入槽：`colors.field`；浮起控件：`colors.raised`；侧栏：`colors.sidebar`。
  - 强调色仅用于主提交按钮、选中圆点/勾选、激活状态提示；状态色严格走 `info` / `warn` / `danger` / `up`。

## 动效清单（Motion Inventory）

| 交互 / 状态变化 | 原生工具 | Token / 参数 | `reduceMotion()` 降级 |
|---|---|---|---|
| 按钮、IconButton、ChoiceCard 按下回弹 | `activeStyle` + CSS transition（`pressSink`） | `0.97` / `0.92` scale，`150 ms ease-out` | 取消缩放与过渡，直接显示按压色 |
| 侧栏收起与展开（`Cmd+B`） | `Animated.timing` 驱动内容面板 `translate` | `220 ms`, `Easing.out(Easing.cubic)` | 立即切换 `paneDocked` 与位置 |
| Switch 开关滑块与轨道变色 | `follow()` 原生弹簧（`AnimatedValue.spring`） | `motion.move`（`stiffness: 504, damping: 38`） | `v.set(next)` 立即到位 |
| Checkbox / Radio 勾选与圆点显隐 | `follow()` 原生弹簧 | `motion.control`（`stiffness: 1218, damping: 70`） | 立即切换不透明度与缩放 |
| Segmented / Tabs 选中滑块迁移 | `nsh/base` `Tabs` `indicatorStyle` 原生弹簧 | 内置弹簧跟踪选中 Tab | 立即跳转 |
| Popover / Select / Menu / Tooltip 弹出 | `createMotion` / `popInStyles` / `createPresence` | `150 ms`, `cubic-bezier(0.16, 1, 0.3, 1)`, `scale 0.96 -> 1` | 无缩放/位移，直接显示 |
| 卡片与空状态入场（`Appear`） | `createAnimatedValue.timing` | `420 ms`, `Easing.out(Easing.cubic)`, `40 ms` stagger | 立即不透明就位 |
| 列表新消息与思考块展开 | `LayoutAnimation.configureNext` | `EaseInEaseOut` | 跳过布局动画 |
| 流式输出脉冲光标（`Caret`） | `animationName: "pulse"` | `900 ms infinite` | 静态光标块，不闪烁 |
| 回到底部按钮与断线提示浮条 | `AnimatedValue.spring` | `motion.settle`（`stiffness: 320, damping: 30`） | `v.set(next)` 立即就位 |
| 繁忙指示器（`Spinner`） | `animationName: "spin"` | `800 ms linear infinite` | 保持静态环或文字状态 |
