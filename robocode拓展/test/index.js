const { ArgumentType, BlockType, ScratchBlocks, formatMessage, send } =
    window.Scratch;

class TeStQmZxNvRbLhJdWkCpBlock {
    constructor(runtime) {
        /**
         * The runtime instantiating this block package.
         * @type {Runtime}
         */
        this.runtime = runtime;
    }

    /**
     * 判断当前正在编程的控制器型号。
     *
     * 两种控制器的屏幕方向是反的，任务面板必须分别排版：
     *   M6      320(X) x 240(Y)  横屏
     *   E6/E7   240(X) x 320(Y)  竖屏
     *
     * 优先读应用状态里的「当前设备扩展」；读不到就返回空串，
     * 由积木上的「控制器」下拉兜底（自动 / M6 / E6）。
     */
    static _detectDevice() {
        try {
            const win = typeof window !== "undefined" ? window : null;
            const st =
                win && win.appStore && typeof win.appStore.getState === "function"
                    ? win.appStore.getState()
                    : null;
            const ext =
                st && st.scratchGui && st.scratchGui.extension
                    ? st.scratchGui.extension.selectDeviceExtions
                    : null;
            if (!ext) return "";
            const raw = String(
                ext.extensionId || ext.id || ext.device || ext.deviceName || ""
            );
            if (/M6/i.test(raw)) return "M6";
            if (/E6|E7/i.test(raw)) return "E6";
        } catch (e) {
            /* 拿不到就当未知，交给下拉 */
        }
        return "";
    }

    static _generateCode() {
        /**
         * 面板生成期状态。
         * > 0 表示当前正在生成「任务面板」里某个任务的积木体。
         * 此时显示类积木（显示舵机角度 / 显示马达编码值）会改成生成
         * 「每帧刷新」形式的函数并注册给面板，而不是自己开一个 while True，
         * 否则任务永远不会返回，面板的触摸轮询会被卡死，而且两边画面互相覆盖。
         */
        let panelDepth = 0;
        const inPanel = () => panelDepth > 0;

        /**
         * 场地学习底层。流程和用词对齐「设置程序」里的场地学习：
         *   扫描场地 -> 结果检测 -> 光电健康参考指数
         *
         * 手动跑一次，学完给一个 0~100 的健康指数：
         *   指数 >= _SITE_PASS_SCORE(60) -> 阈值写进控制器，显示「设置成功」+ 两声提示音
         *   指数 <  60                  -> 不写阈值，显示「请重新学习」+ 三声提示音
         * 阈值由控制器自己保存，重跑程序仍然有效，所以确认成功后把积木删掉即可。
         *
         * 4 光电（默认 P1~P4）：
         *   反复采样 sensor.GetLightSensor(p)（0~4095，越白数值越大），
         *   每一路都保留完整样本，扫完再统一算（见 _site_calc）：
         *     lo / hi = 样本的 P10 / P90 —— 截掉两端各 10% 的异常值，
         *               比 min/max 抗噪（一个反光点不会把阈值带偏）
         *     阈值     = 1D k-means(k=2) 迭代 5 次，收敛到「黑样本均值」和
         *               「白样本均值」的中点；黑白分布不对称时比简单中点更准
         *     样本黑白两侧占比都要 >= 15%，否则判这一路「样本不足」
         *   健康指数 = 四路里最小的（hi - lo） * 100 / _SITE_FULL_SPAN，上限 100。
         *   成功时阈值写回 sensor.SetLightSensorThreshold(p, 阈值)。
         *   之后 sensor.GetLightSensorData(p) 就能直接用：
         *       1 = 光值低于阈值（压黑线）   0 = 高于阈值（白）
         *
         *   「让车记住」：成功时再把每路的黑白差写进 E001~E004（P1~P4），
         *   断电不丢。读的一方用「中点 ± 黑白差/2」还原压线 / 底色两个光值，
         *   所以 PID巡线 这类扩展重跑程序时不用再教一遍。
         *   只动 E001~E004（用户自由存放区），E025 之后是加密学习值，绝不能写。
         *
         * 循迹卡（BE-1149，默认插 P1）：
         *   先调卡片自带的自动扫描 trace.SetTraceV2I2Threshold(端口, 秒)
         *   （官方做法，固件兼容性最好）；再自己采 2 秒相对值，用同一套算法
         *   算阈值，用 trace.SetTraceV2Threshold(端口, 通道, 阈值) 写回去
         *   （0~255，和命令 1~7 的相对值同量纲）。写不进去也不影响——
         *   卡片自己扫的那一套还在。
         */
        /**
         * 屏幕排版工具（所有「显示数据」积木共用）。
         *
         * 之前每个显示积木各写一套坐标，问题很多：
         *   - 标题画在 y=290（屏幕最底部），提示画在 y=40，上下颠倒；
         *   - 行距 70px，一行字只有 16px 高，中间大片空白；
         *   - 数据从下往上排（P1 在最下面、P4 在最上面），看的时候要倒着读；
         *   - 位数变短不补空格，屏幕上残留旧数字；
         *   - M6（240 高）上按 320 排版的坐标直接跑到屏幕外面。
         *
         * 现在统一成一套版式：
         *   ┌ 标题栏   y=0~26   （左侧标题 + 一条分隔线）
         *   │ 内容区   y=36~sh-36
         *   └ 底栏     y=sh-30  （分隔线 + 操作提示）
         *
         * 屏：E6/E7 240x320 竖屏，M6 320x240 横屏。
         * 字：ASCII 8x16，中文 16x16 —— 240 宽正好 30 个半角字符。
         * 坐标：y 越小越靠上（M6 与 E6 一致，任务面板已实测）。
         *
         * 只在需要显示的积木里注册，不显示的程序不会多带这段代码。
         */
        const UI_CORE = `
# ============================================================
#  屏幕排版工具 —— 由「数据测试」扩展自动生成
#
#  版式（所有显示积木统一）：
#      y = 0  ~ 26    标题栏：左侧标题 + 底部分隔线
#      y = 36 ~ sh-36 内容区
#      y = sh-30      底栏分隔线，下面一行是操作提示
#
#  颜色约定：
#      青 标题 / 进度     绿 成功 / 结果
#      红 失败            黄 需要注意的地方
#      灰 次要说明        白 正文
# ============================================================

_UI_SW      = 240      # 屏宽（E6/E7）。M6 是 320，分隔线短一点不影响阅读
_UI_TITLE_H = 26       # 标题栏高度
_UI_LINE    = 0x4208   # 分隔线：深灰
_UI_C_TITLE = 0x07FF   # 青
_UI_C_OK    = 0x07E0   # 绿
_UI_C_BAD   = 0xF800   # 红
_UI_C_HI    = 0xFFE0   # 黄
_UI_C_DIM   = 0x8410   # 灰
_UI_C_TXT   = 0xFFFF   # 白


def _ui_pad(s, n):
    # 右侧补空格到 n 个字符。这块屏不会自动擦旧字符，
    # 字符串变短时不补就会残留上一次的数字（1500 -> 0 变成「0500」）。
    s = str(s)
    while len(s) < n:
        s = s + " "
    return s


def _ui_rpad(s, n):
    # 左侧补空格到 n 个字符（数值右对齐，位数变化时不会左右跳）
    s = str(s)
    while len(s) < n:
        s = " " + s
    return s


def _ui_i(v, n):
    # 整数右对齐
    return _ui_rpad(str(int(v)), n)


def _ui_f1(v):
    # 保留 1 位小数（不用 format，兼容精简版 MicroPython）
    s = ""
    if v < 0.0:
        s = "-"
        v = -v
    n = int(v * 10.0 + 0.5)
    return s + str(n // 10) + "." + str(n % 10)


def _ui_head(title):
    # 标题栏：清屏 -> 标题 -> 分隔线
    rcu.SetLCDClear(0x0000)
    rcu.SetDisplayStringXY(8, 6, title, _UI_C_TITLE, 0x0000, 0)
    rcu.SetLCDRectangle2(0, _UI_TITLE_H, _UI_SW - 2, 1, 1, _UI_LINE)


def _ui_rule(y):
    # 内容区里的分组分隔线
    rcu.SetLCDRectangle2(0, y, _UI_SW - 2, 1, 1, _UI_LINE)


def _ui_foot(tip, sh):
    # 底栏：分隔线 + 操作提示。tip 为空就只画线
    y = sh - 30
    _ui_rule(y)
    if tip != "":
        rcu.SetDisplayStringXY(8, y + 8, tip, _UI_C_DIM, 0x0000, 0)


def _ui_bar(y, pct, sh):
    # 进度条：深灰底槽 + 青色填充
    x = 12
    w = _UI_SW - 24
    rcu.SetLCDRectangle2(x, y, w, 10, 1, 0x2104)
    fw = w * pct // 100
    if fw < 2:
        fw = 2
    if fw > w:
        fw = w
    rcu.SetLCDRectangle2(x, y, fw, 10, 1, _UI_C_TITLE)
`;

        const SITE_CORE = `
# ============================================================
#  场地学习  —— 由「数据测试」扩展自动生成
#
#  流程和用词对齐「设置程序」里的场地学习：
#      扫描场地  ->  结果检测  ->  光电健康参考指数
#
#  手动跑一次就行：学完给一个 0~100 的健康指数，
#      指数 >= _SITE_PASS_SCORE  -> 阈值写入控制器，显示「设置成功」+ 两声提示音
#      指数 <  _SITE_PASS_SCORE  -> 不写阈值，显示「请重新学习」+ 三声提示音
#  确认「设置成功」之后，这个积木就可以从程序里删掉了
#  （阈值存在控制器里，重跑程序仍然有效，不需要每次重学）。
#
#  4 光电（默认 P1~P4）：
#      在黑白线之间来回移动，每一路都保留完整样本，扫完统一算：
#          lo / hi = P10 / P90   （截掉两端各 10% 的异常值，比 min/max 抗噪）
#          阈值     = 1D k-means(k=2) 迭代收敛到两类均值的中点
#      黑白差越大说明对比越明显。指数取四路里最差那一路：
#          健康指数 = 最小黑白差 * 100 / _SITE_FULL_SPAN   （上限 100）
#      成功时阈值写回控制器：
#          sensor.SetLightSensorThreshold(端口, 阈值)
#      之后 sensor.GetLightSensorData(端口) 可以直接用：
#          1 = 光值低于阈值（压黑线）     0 = 高于阈值（白）
#
#      同时把每路的黑白差写进控制器 E001~E004（P1~P4 各一个地址），
#      这样「PID巡线」扩展开机就能读回来还原示教值，不用每次重跑都重学：
#          中点 = sensor.GetLightSensorThreshold(端口)
#          黑白差 = rcu.GetData(E001 + 端口 - 1)
#          压线光值 / 底色光值 = 中点 ∓ 黑白差/2
#      E001~E007 是官方的「用户自由存放数据区」，明文、断电不丢；
#      E025 之后是加密的学习值，写了会让官方程序算错，所以只动 E001~E004。
#      评分不合格时不写（保持上一次的好数据），屏幕会提示「没记住」。
#
#  循迹卡（BE-1149，默认插在 P1）：
#      先调卡片自带的自动扫描：trace.SetTraceV2I2Threshold(端口, 秒数)
#      （官方做法，固件兼容性最好）；再自己采 2 秒相对值，用同一套
#      分位数 + 迭代均值算阈值，用 trace.SetTraceV2Threshold(端口, 通道, 阈值)
#      写回去（0~255，与命令 1~7 的相对值同量纲）。
#      写不进去也不影响——卡片自己扫的那一套还在。
#      阈值仍可用命令 11~17 读回显示。
# ============================================================

_SITE_FULL_SPAN = 2000      # 4 光电：黑白差达到这个值就是满分
_SITE_FULL_TRACE = 150      # 循迹卡：相对值差达到这个值就是满分
_SITE_PASS_SCORE = 60       # 健康指数 >= 这个值算「设置成功」，否则提示重新学习
_SITE_TRACE_PORT = 1        # 循迹卡插在哪个端口（P1~P8）
_SITE_SCORE = 0             # 最近一次的评分

# ---- 「让车记住」：学完把黑白差写进控制器的用户自由存放区 ----
#   E001~E007 是官方的「用户自由存放数据区」，明文、可读可写、断电不丢；
#   E025 之后的学习值是加密的（芯片 ID 异或），写了官方程序反而会算错，绝对不要碰。
#   这里只占 E001~E004（对应 P1~P4），每路存一个「黑白差」：
#       中点（压线+底色)/2 已经由 sensor.SetLightSensorThreshold 存好了，
#       两个数合起来就能还原「压线光值」和「底色光值」，4 个地址刚好够 4 路。
#       存的是绝对值，黑白方向由读的一方按自己的「巡线颜色」判断。
_SITE_SAVE_SPAN = 1         # 1 = 学完自动记住；0 = 只写阈值不记（不改 E 区）
_SITE_SPAN_BASE = 1         # 起始地址：P1~P4 -> E001~E004
_SITE_SPAN_MAX = 4095       # 12 位 ADC 满量程（0~4095），超出按满量程存


def _site_mode(mode):
    # mode: 0 = 自动（读 E007），4 = 强制 4 光电，7 = 强制循迹卡
    if mode == 0:
        mode = rcu.GetData(7)
    if mode == 7:
        return 7
    return 4


def _site_score(span, full):
    # 黑白差换算成 0~100 的评分，越大说明黑白对比越明显
    s = span * 100 // full
    if s > 100:
        s = 100
    if s < 0:
        s = 0
    return s


def _site_pct(ss, p):
    # ss 已升序，取第 p 百分位（p 用整数，如 10 / 90）
    n = len(ss)
    if n < 1:
        return 0
    i = n * p // 100
    if i > n - 1:
        i = n - 1
    return ss[i]


def _site_calc(ss):
    # 一路样本（已升序）-> (lo, hi, thr, ok)
    #
    # 为什么要比「最小/最大取中点」更复杂：
    #   1) min/max 对单个异常点极敏感。车经过反光贴、场地有个亮点，
    #      最大值就被拉高一次，阈值跟着偏，整场都不准。
    #      这里用 P10 / P90 截掉两端各 10% 的极端样本。
    #   2) 黑白分布往往不对称（黑线窄、白底宽），中点不是最优分界。
    #      用 1D k-means（k=2）迭代几次，阈值会收敛到「黑样本均值」和
    #      「白样本均值」的正中间，更贴合实际分布。
    #   3) 顺便判断这一路到底有没有扫到线：黑白两侧样本都至少占 15%，
    #      否则说明一直停在黑里或白里，这次数据不能用。
    n = len(ss)
    if n < 8:
        return 0, 0, 0, 0
    lo = _site_pct(ss, 10)
    hi = _site_pct(ss, 90)
    if hi - lo < 1:
        return lo, hi, lo, 0
    thr = (lo + hi) // 2
    c0 = 0
    c1 = 0
    for _k in range(5):
        s0 = 0
        c0 = 0
        s1 = 0
        c1 = 0
        for v in ss:
            if v <= thr:
                s0 = s0 + v
                c0 = c0 + 1
            else:
                s1 = s1 + v
                c1 = c1 + 1
        if c0 == 0 or c1 == 0:
            break
        nt = (s0 // c0 + s1 // c1) // 2
        if nt == thr:
            break
        thr = nt
    minor = c0
    if c1 < c0:
        minor = c1
    ok = 0
    if minor * 100 >= n * 15:
        ok = 1
    return lo, hi, thr, ok


def _site_save_span(lo, hi):
    # 把每路的黑白差写进控制器 E001~E004（P1~P4 各一个地址），断电不丢。
    # 只存黑白差、不存中点：中点已经由 sensor.SetLightSensorThreshold 存进控制器了，
    # 读的一方用「中点 ± 黑白差/2」就能还原压线光值和底色光值，4 个地址够 4 路。
    # 只写自己这 4 个地址，不碰官方参数区（E025 之后是加密的）。
    if _SITE_SAVE_SPAN != 1:
        return
    for i in range(4):
        span = hi[i] - lo[i]
        if span < 0:
            span = -span
        if span > _SITE_SPAN_MAX:
            span = _SITE_SPAN_MAX
        rcu.SetData(_SITE_SPAN_BASE + i, span)


def _site_beep(n):
    # 提示音：成功两声、失败三声（跟设置程序的「do re mi」/「滴滴滴」是一个意思）
    for i in range(n):
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.08)
        rcu.SetInBeep(0)
        rcu.SetWaitForTime(0.12)


def _site_show_4(lo, hi, thr, okc, span, sh):
    # 结果页：健康指数 + 四路「高/低 (阈值)」+ 最小黑白差
    ok = 0
    if _SITE_SCORE >= _SITE_PASS_SCORE:
        ok = 1
    _ui_head("场地学习 · 4 光电")
    if ok == 1:
        rcu.SetDisplayStringXY(8, 34, _ui_pad("健康指数 " + str(_SITE_SCORE) + "  设置成功", 20), _UI_C_OK, 0x0000, 0)
        _site_beep(2)
    else:
        rcu.SetDisplayStringXY(8, 34, _ui_pad("健康指数 " + str(_SITE_SCORE) + "  请重新学习", 20), _UI_C_BAD, 0x0000, 0)
        _site_beep(3)
    _ui_rule(58)
    if sh < 280:
        # M6 只有 240 高：底栏线在 210，四行 + 两行说明必须压在 210 以内
        top = 60
        h = 28
        y_span = 172
        y_mem = 192
    else:
        top = 68
        h = 44
        y_span = 226
        y_mem = 250
    for i in range(4):
        if ok == 1 and okc[i] == 1:
            # 只有评分合格才写阈值：宁可保持上一次的好参数，也不写进一组烂的
            sensor.SetLightSensorThreshold(i + 1, thr[i])
        if okc[i] == 0:
            line = "P" + str(i + 1) + "  没扫到线"
            c = _UI_C_BAD
        else:
            line = "P" + str(i + 1) + "  " + str(hi[i]) + "/" + str(lo[i]) + "  (" + str(thr[i]) + ")"
            c = _UI_C_TXT
            if _site_score(hi[i] - lo[i], _SITE_FULL_SPAN) < _SITE_PASS_SCORE:
                c = _UI_C_BAD
        rcu.SetDisplayStringXY(8, top + i * h, _ui_pad(line, 24), c, 0x0000, 0)
    rcu.SetDisplayStringXY(8, y_span, "最小黑白差 " + str(span), _UI_C_DIM, 0x0000, 0)
    if ok == 1:
        # 评分合格才记：学废了宁可保持上一次的好数据，也不写一组烂的把车带坏
        _site_save_span(lo, hi)
        rcu.SetDisplayStringXY(8, y_mem, "已记住 重跑不用再学", _UI_C_OK, 0x0000, 0)
    else:
        rcu.SetDisplayStringXY(8, y_mem, "没记住 仍是上一次的数据", _UI_C_DIM, 0x0000, 0)


def _site_learn_4(seconds, sh):
    global _SITE_SCORE
    _ui_head("场地学习 · 4 光电")
    rcu.SetDisplayStringXY(8, 34, "慢速来回走 至少 3 个来回", _UI_C_HI, 0x0000, 0)
    top = 58
    h = 44
    if sh < 280:
        h = 30
    # 每一路都留完整样本，扫完统一算分位数；比边采边记极值抗噪得多
    buf = [[], [], [], []]
    n = int(seconds * 20)
    if n < 1:
        n = 1
    for k in range(n):
        for i in range(4):
            v = sensor.GetLightSensor(i + 1)
            buf[i].append(v)
            rcu.SetDisplayStringXY(8, top + i * h, "P" + str(i + 1) + _ui_i(v, 8), _UI_C_TXT, 0x0000, 0)
        if sh >= 280:
            rcu.SetDisplayStringXY(8, sh - 64, "剩余 " + _ui_f1((n - k) / 20.0) + " 秒", _UI_C_DIM, 0x0000, 0)
            _ui_bar(sh - 44, (k + 1) * 100 // n, sh)
        rcu.SetWaitForTime(0.05)
    lo = [0, 0, 0, 0]
    hi = [0, 0, 0, 0]
    thr = [0, 0, 0, 0]
    okc = [0, 0, 0, 0]
    for i in range(4):
        buf[i].sort()
        lo[i], hi[i], thr[i], okc[i] = _site_calc(buf[i])
    # 某一侧样本不足就当这路没扫到线：黑白差记 0，直接把总分拉下来
    spans = [0, 0, 0, 0]
    for i in range(4):
        if okc[i] == 1:
            spans[i] = hi[i] - lo[i]
    span = spans[0]
    for i in range(1, 4):
        if spans[i] < span:
            span = spans[i]
    _SITE_SCORE = _site_score(span, _SITE_FULL_SPAN)
    _site_show_4(lo, hi, thr, okc, span, sh)


def _site_learn_trace(seconds, sh):
    global _SITE_SCORE
    _ui_head("场地学习 · 循迹卡")
    rcu.SetDisplayStringXY(8, 34, "慢速来回走 至少 3 个来回", _UI_C_HI, 0x0000, 0)
    # 7 行比 4 路密：M6（240 高）再压一档，别顶到底栏
    if sh < 280:
        top = 52
        h = 21
    else:
        top = 56
        h = 28
    sec = int(seconds)
    if sec < 1:
        sec = 1
    # 先让卡片自己扫一遍（官方做法，固件兼容性最好），
    # 再自己采 2 秒相对值，用同一套分位数 + 迭代均值算出更准的阈值写回去。
    # 万一固件不支持写阈值，卡片自己扫的那一套还在，不影响使用。
    trace.SetTraceV2I2Threshold(_SITE_TRACE_PORT, sec)
    buf = [[], [], [], [], [], [], []]
    for k in range(40):
        for i in range(7):
            buf[i].append(trace.GetTraceV2I2C(_SITE_TRACE_PORT, i + 1))
        for i in range(7):
            rcu.SetDisplayStringXY(8, top + i * h, "CH" + str(i + 1) + _ui_i(buf[i][k], 6), _UI_C_TXT, 0x0000, 0)
        if sh >= 280:
            rcu.SetDisplayStringXY(8, sh - 64, "采样 " + str(k + 1) + "/40", _UI_C_DIM, 0x0000, 0)
            _ui_bar(sh - 44, (k + 1) * 100 // 40, sh)
        rcu.SetWaitForTime(0.05)
    lo = [0, 0, 0, 0, 0, 0, 0]
    hi = [0, 0, 0, 0, 0, 0, 0]
    thr = [0, 0, 0, 0, 0, 0, 0]
    okc = [0, 0, 0, 0, 0, 0, 0]
    for i in range(7):
        buf[i].sort()
        lo[i], hi[i], thr[i], okc[i] = _site_calc(buf[i])
    spans = [0, 0, 0, 0, 0, 0, 0]
    for i in range(7):
        if okc[i] == 1:
            spans[i] = hi[i] - lo[i]
    span = spans[0]
    for i in range(1, 7):
        if spans[i] < span:
            span = spans[i]
    _SITE_SCORE = _site_score(span, _SITE_FULL_TRACE)

    # ---- 结果页 ----
    ok = 0
    if _SITE_SCORE >= _SITE_PASS_SCORE:
        ok = 1
    _ui_head("场地学习 · 循迹卡")
    if ok == 1:
        rcu.SetDisplayStringXY(8, 32, _ui_pad("健康指数 " + str(_SITE_SCORE) + "  设置成功", 20), _UI_C_OK, 0x0000, 0)
        _site_beep(2)
    else:
        rcu.SetDisplayStringXY(8, 32, _ui_pad("健康指数 " + str(_SITE_SCORE) + "  请重新学习", 20), _UI_C_BAD, 0x0000, 0)
        _site_beep(3)
    rcu.SetDisplayStringXY(8, 56, "最小黑白差 " + str(span), _UI_C_DIM, 0x0000, 0)
    _ui_rule(80)
    if sh < 280:
        top = 82
        h = 18
    else:
        top = 92
        h = 24
    for i in range(7):
        if ok == 1 and okc[i] == 1:
            # 阈值 0~255，和命令 1~7 的相对值同量纲
            trace.SetTraceV2Threshold(_SITE_TRACE_PORT, i + 1, thr[i])
        # 读回卡片里实际生效的阈值（写不进去也能看到原值）
        t = trace.GetTraceV2I2C(_SITE_TRACE_PORT, 11 + i)
        c = _UI_C_TXT
        if okc[i] == 0:
            c = _UI_C_BAD
        elif _site_score(spans[i], _SITE_FULL_TRACE) < _SITE_PASS_SCORE:
            c = _UI_C_BAD
        rcu.SetDisplayStringXY(8, top + i * h, _ui_pad("CH" + str(i + 1) + _ui_i(t, 6) + "  差" + str(spans[i]), 18), c, 0x0000, 0)


def _site_hold():
    # 面板里跑的时候，结果要停在屏幕上等你看完（点屏幕 / 按左键继续，最多 30 秒）
    t = 0
    while t < 600:
        if rcu.GetTouchScreen():
            break
        if rcu.GetLeftButton():
            break
        rcu.SetWaitForTime(0.05)
        t = t + 1


def site_learn(mode, seconds, hold, sh):
    if sh < 280:
        sh = 240
    else:
        sh = 320
    if _site_mode(mode) == 7:
        _site_learn_trace(seconds, sh)
    else:
        _site_learn_4(seconds, sh)
    if hold == 1:
        _ui_foot("点屏幕继续", sh)
        _site_hold()
`;

        /**
         * 自动整定 PID 底层（继电器反馈法 / Åström-Hägglund）。
         *
         * 原理：不用 P 控制，改用「继电器」——误差 > 0 就给差速 +A，< 0 就给 -A。
         * 车会自己进入稳定的等幅摆动（极限环）。测出摆动周期 Tu 和幅值 a，
         * 就能反推临界增益 Ku = 4A / (pi * a)，再用 Tyreus-Luyben 换算成 PID。
         *
         * 为什么选 TL 而不是 Ziegler-Nichols：
         *   ZN 的 Ti = Tu/2 对巡线车太激进，直道上会左右晃；
         *   TL 的 Ti = 2.2*Tu 慢得多，积分几乎不起作用，直道稳，接近手调手感。
         *
         * 测出来的三个数直接显示在屏幕上，自己抄进「PID巡线」扩展的参数表。
         * 这个积木只在整定时用，正式比赛程序里删掉即可。
         */
        const TUNE_CORE = `
# ============================================================
#  自动整定 PID —— 继电器反馈法
#
#  一次直道测试（3~6 秒）就能算出 Kp / Ki / Kd：
#    1) 车用 bang-bang 差速左右摆（误差 > 0 -> +A，< 0 -> -A）
#    2) 进入稳定等幅摆动后，测周期 Tu（拍）和幅值 a（误差峰值）
#    3) Ku = 4A / (pi * a)
#    4) Kp = 0.51*Ku，Ti = Tu/2，Td = Tu/8
#       Ki = Kp/Ti，Kd = Kp*Td
#       （0.51 比 ZN 的 0.6 保守一档：继电器法测出的 Ku 比真实临界值高约 12%，
#         0.51 实际落在临界值的 75% 左右，既有响应又不会左右晃）
#
#  注意：
#    - 只用直道。弯道大偏差是非线性区，测出来的参数会偏软。
#    - 4 光电要先跑过「场地学习」，否则量纲不同（算出来的 Kp 会很小）。
#    - 整定过程绕开了电机死区补偿，输出是严格方波，这样 Ku 才准。
#      代价是实测增益比运行时小 5~10%，填进去后车会略「硬」，微调即可。
# ============================================================

_TUNE_PORT     = 1        # 循迹卡插在哪个端口
_TUNE_BASE     = 40       # 整定时的默认基础速度（积木上的「速度」参数会覆盖它）
_TUNE_CONTRAST = 300      # 循迹卡模拟值极差门槛（和 PID巡线 一致）
_TUNE_ON       = 50       # 黑度门槛（和 PID巡线 一致）
_TUNE_TICK_HZ  = 200      # 兜底控制频率（拍/秒）；实际频率开机时实测，见 _tune_hz()
_TUNE_MIN_A    = 8.0      # 幅值小于这个 -> 车根本没摆起来，失败
_TUNE_MAX_A    = 98.0     # |误差| 连续超这个 -> 快脱线了，中止
_TUNE_BIG_N    = 25       # 要连续这么多拍才算「真脱线」（4 光电摆到边缘会瞬时擦一下 98）
_TUNE_LOST     = 40       # 连续这么多拍读不到线 -> 失败
_TUNE_LOST_REV = 4        # 连续这么多拍读不到线 -> 先反打方向找回来（不是直接判失败）
_TUNE_HYST     = 5.0      # 继电器滞环宽度（误差量纲 ±100）。太小会停在平衡点
_TUNE_PEAK_PCT = 85       # 半周期幅值取 85 分位，不用最大值（抗单拍饱和尖峰）
_TUNE_VREF     = 80.0     # 电压补偿基准（和 PID巡线 的 PID_VOLT_REF 一致）
_TUNE_MIN_AMP  = 12.0     # 电压补偿后振幅小于这个 -> 摆不起来，直接说清楚原因

_TUNE_WHITE   = 0         # 1 = 白线
_TUNE_OK      = 0
_TUNE_KP      = 0.0
_TUNE_KI      = 0.0
_TUNE_KD      = 0.0
_TUNE_KU      = 0.0
_TUNE_TU      = 0.0
_TUNE_AMP_A   = 0.0
_TUNE_TICKS   = 0
_TUNE_NPER    = 0        # 已测到的完整摆动周期数（失败时也显示，用来判断车有没有摆起来）
_TUNE_WHY     = ""
_TUNE_AMP_USED = 0.0      # 本次实际使用的振幅（电压补偿 / 速度钳制之后的真实值）
_TUNE_SPD_USED = 0.0      # 本次实际使用的基础速度（同上）
_TUNE_HZ      = 200.0     # 实测控制频率（拍/秒），用来把「秒」换算成拍

# 整定循环里要读时钟才知道自己跑多快。MicroPython 标准有 time.ticks_ms，
# 但精简固件不一定有 —— 拿不到就退回 _TUNE_TICK_HZ 的估算值，功能不受影响。
try:
    import time as _tune_time
    _TUNE_HAS_TIME = 1
except:
    _tune_time = None
    _TUNE_HAS_TIME = 0

# 阵列类型：-1 = 还没判断，0 = 4 光电，1 = 循迹卡
# 原来只认 E007 == 7，E007 是 0（没在设置程序里选过）时会一律当成 4 光电，
# 用循迹卡的人就会看到「没有场地学习数据」——其实卡片好好的。
# 现在 E007 没记录时先看哪边真的有数据，并缓存下来（不能每拍都去读 I2C）。
_TUNE_MODE    = -1
_TUNE_DIAG    = ""        # 失败时的诊断信息（E007 / E001~E004 实际值）

# 4 光电：从场地学习存下的数据还原「压线光值」和「黑白差（带符号）」
_TUNE_CZ_V = [-1.0, -1.0, -1.0, -1.0]
_TUNE_CZ_S = [1.0, 1.0, 1.0, 1.0]


def _tune_fmt3(v):
    # 保留 3 位小数（不用 format，兼容精简版 MicroPython）
    s = ""
    if v < 0.0:
        s = "-"
        v = -v
    n = int(v * 1000.0 + 0.5)
    q = n // 1000
    r = n - q * 1000
    if r < 10:
        return s + str(q) + ".00" + str(r)
    if r < 100:
        return s + str(q) + ".0" + str(r)
    return s + str(q) + "." + str(r)


def _tune_fmt4(v):
    # 保留 4 位小数。Ki 常常是 0.001 级，只留 3 位会把它四舍五入成 0.002，
    # 误差 20% 以上，填进参数表就不准了。
    s = ""
    if v < 0.0:
        s = "-"
        v = -v
    n = int(v * 10000.0 + 0.5)
    q = n // 10000
    r = str(n - q * 10000)
    while len(r) < 4:
        r = "0" + r
    return s + str(q) + "." + r


def _tune_clamp(v):
    if v > 100.0:
        return 100
    if v < -100.0:
        return -100
    return int(v)


def _tune_cz_ok(i):
    # 第 i 路有没有可用的场地学习数据：黑白差（E00i）和阈值（中点）都有效
    span = rcu.GetData(i)
    if span < 50 or span > 4095:
        return False
    mid = sensor.GetLightSensorThreshold(i)
    return mid > 0 and mid <= 4095


def _tune_has_cz():
    # 误差只由 P2 / P3 两路算出来，这两路有数据才算「学过」。
    # P1 / P4 是给路口判断用的，缺了不影响整定。
    return _tune_cz_ok(2) and _tune_cz_ok(3)


def _tune_has_trace():
    # 循迹卡：能读到 7 路 12 位模拟值（全 0 = 卡没插或没上电）
    try:
        s = 0
        for i in range(1, 8):
            v = trace.GetTraceV2I2C(_TUNE_PORT, i)
            if v < 0 or v > 4095:
                return False
            s = s + v
        return s > 0
    except:
        return False


def _tune_detect():
    # 判断这次用的是哪种阵列，结果缓存进 _TUNE_MODE。
    #   E007 = 7 -> 循迹卡，E007 = 4 -> 4 光电（设置程序里明确选过，照它走）
    #   E007 没记录 -> 看哪边真的有数据，省得用户还得先去设置程序里选一遍
    global _TUNE_MODE
    m = rcu.GetData(7)
    if m == 7:
        _TUNE_MODE = 1
    elif m == 4:
        _TUNE_MODE = 0
    elif _tune_has_trace():
        # 先判卡：能实时读到 7 路有效模拟值是「硬证据」。
        # E001~E004 只是历史学习数据，换过阵列不会自动清，
        # 拿它当第一判据会把「插着卡、但以前学过 4 光电」的人判错。
        _TUNE_MODE = 1
    elif _tune_has_cz():
        _TUNE_MODE = 0
    else:
        _TUNE_MODE = 0
    return _TUNE_MODE


def _tune_trace_on():
    if _TUNE_MODE < 0:
        _tune_detect()
    return _TUNE_MODE == 1


def _tune_diag():
    # 失败时把「卡里到底存了什么」摊出来，省得只能猜
    m = rcu.GetData(7)
    if m == 7:
        s = "E007=7 循迹卡"
    elif m == 4:
        s = "E007=4 4光电"
    else:
        s = "E007=" + str(m) + " 未设"
    if not _tune_trace_on():
        s = s + "  E1~4 "
        for i in range(1, 5):
            if i > 1:
                s = s + "/"
            s = s + str(rcu.GetData(i))
    return s


def _tune_hold():
    # 结果停在屏幕上等你看完（点屏幕 / 按左键，最多 30 秒）
    t = 0
    while t < 600:
        if rcu.GetTouchScreen():
            break
        if rcu.GetLeftButton():
            break
        rcu.SetWaitForTime(0.05)
        t = t + 1


# ---------------- 读横向偏差 ----------------
# 量纲和「PID巡线」扩展保持一致（大约 ±100），这样算出来的 Kp/Ki/Kd 能直接填过去。

def _tune_err_trace():
    # 循迹卡：7 路模拟值做重心法（和 PID巡线 的 trace_black 同一套）
    lo = 4095
    hi = 0
    raw = [0, 0, 0, 0, 0, 0, 0, 0]
    for i in range(1, 8):
        v = trace.GetTraceV2I2C(_TUNE_PORT, i)
        if v < 0:
            v = 0
        elif v > 4095:
            v = 4095
        raw[i] = v
        if v < lo:
            lo = v
        if v > hi:
            hi = v
    span = hi - lo
    if span < _TUNE_CONTRAST:
        return (0.0, False)          # 没有对比度：全白 / 全黑 / 卡装太高
    sum_v = 0.0
    sum_w = 0.0
    for i in range(1, 8):
        if _TUNE_WHITE == 1:
            n = (raw[i] - lo) * 100.0 / span
        else:
            n = (hi - raw[i]) * 100.0 / span
        if n < 1.0:
            n = 1.0
        elif n > 100.0:
            n = 100.0
        if n < _TUNE_ON:
            n = 0.0
        sum_v = sum_v + n
        sum_w = sum_w + n * (i - 4)
    if sum_v < 30.0:
        return (0.0, False)
    return (sum_w / sum_v * 33.0, True)


def _tune_prep_cz():
    # 4 光电：从 E001~E004（黑白差）+ 阈值（中点）还原压线光值
    for i in range(1, 5):
        if not _tune_cz_ok(i):
            _TUNE_CZ_V[i - 1] = -1.0
            continue
        span = rcu.GetData(i)
        mid = sensor.GetLightSensorThreshold(i)
        half = span // 2
        if _TUNE_WHITE == 1:
            _TUNE_CZ_V[i - 1] = mid + half
            _TUNE_CZ_S[i - 1] = -float(span)
        else:
            _TUNE_CZ_V[i - 1] = mid - half
            _TUNE_CZ_S[i - 1] = float(span)
    # P2 / P3 才是误差来源，缺了这两路就没法归一化（P1 / P4 只管路口）
    return _TUNE_CZ_V[1] >= 0.0 and _TUNE_CZ_V[2] >= 0.0


def _tune_cz_norm(i):
    # 归一化：压线 ≈ 0，离线上 ≈ 1（黑白线通用）
    if _TUNE_CZ_V[i - 1] < 0.0:
        return None
    return (sensor.GetLightSensor(i) - _TUNE_CZ_V[i - 1]) / _TUNE_CZ_S[i - 1]


def _tune_err_cz():
    n2 = _tune_cz_norm(2)
    n3 = _tune_cz_norm(3)
    if n2 is not None and n3 is not None:
        return ((n3 - n2) * 100.0, True)
    # 没有场地学习数据：退回原始光值差（量纲几千，算出来的 Kp 会很小）
    a = float(sensor.GetLightSensor(3) - sensor.GetLightSensor(2))
    if _TUNE_WHITE == 1:
        a = -a
    return (a, True)


def _tune_err():
    if _tune_trace_on():
        return _tune_err_trace()
    return _tune_err_cz()


def _tune_pct(buf, p):
    # 取 buf 的第 p 百分位（p = 0~100）。用分位数而不是最大值：
    # 4 光电摆到线边缘时会瞬时饱和到 100，一个这样的尖峰就能把「幅值」拉到 100，
    # Ku 跟着小一个数量级，Kp 直接算废。
    n = len(buf)
    if n == 0:
        return 0.0
    b = sorted(buf)
    k = n * p // 100
    if k >= n:
        k = n - 1
    return b[k]


def _tune_plan(base, amp):
    # 按当前电压算出「真正会发出去」的基础速度和振幅，返回 (b, a, 电压, vk)。
    # 电压补偿会把两者一起放大，放大后不能撞 100 —— 撞了 clamp 会偷偷削掉振幅，
    # 而 Ku 又按名义振幅算，Kp 就会偏大。所以准备页和主循环必须用同一份结果。
    v = rcu.GetInVotage()
    vk = 1.0
    if v > 0:
        vk = _TUNE_VREF / v
    b = base * vk
    # 振幅不能吃光基础速度：留 8 的余量，保证内轮始终朝前转。
    # 内轮反转后车是「原地扭」而不是「左右摆」，测出来全是错的。
    if b > 92.0:
        b = 92.0
    a = amp * vk
    if a > 100.0 - b:
        a = 100.0 - b
    if a < 0.0:
        a = 0.0
    return (b, a, v, vk)


def _tune_hz():
    # 实测控制频率：跑 40 拍和主循环同一套读数，用 ticks_ms 量出每拍多久。
    # 为什么必须实测：循环里有 7 次 I2C（循迹卡）或 2 次 AD（4 光电），
    # 实际只有 100~200Hz。写死 200 的话，「最长 6 秒」会真的跑成 10 秒以上，
    # 进度条也不准 —— 用户会以为程序卡住了。
    global _TUNE_HZ, _TUNE_HAS_TIME
    if _TUNE_HAS_TIME == 0:
        return _TUNE_HZ
    try:
        t0 = _tune_time.ticks_ms()
        for i in range(40):
            _tune_err()
        dt = _tune_time.ticks_diff(_tune_time.ticks_ms(), t0)
    except:
        # 固件没有 ticks_ms / 阵列读不到 -> 老实用估算值，不影响整定
        _TUNE_HAS_TIME = 0
        return _TUNE_HZ
    if dt < 5:
        return _TUNE_HZ
    hz = 40000.0 / dt
    if hz < 20.0:
        hz = 20.0
    elif hz > 500.0:
        hz = 500.0
    _TUNE_HZ = hz
    return hz


# ---------------- 稳定判定 ----------------

def _tune_stable(ps, pk):
    # 最近 3 个周期的周期波动 < 15%、幅值波动 < 20% 就算稳定
    n = len(ps)
    if n < 3:
        return False
    p0 = (ps[n - 1] + ps[n - 2] + ps[n - 3]) / 3.0
    a0 = (pk[n - 1] + pk[n - 2] + pk[n - 3]) / 3.0
    if p0 <= 0.0 or a0 <= 0.0:
        return False
    for i in range(n - 3, n):
        if math.fabs(ps[i] - p0) > p0 * 0.15:
            return False
        if math.fabs(pk[i] - a0) > a0 * 0.20:
            return False
    return True


# ---------------- 主循环 ----------------

def _tune_loop(amp, tmax, base, sh):
    global _TUNE_OK, _TUNE_KP, _TUNE_KI, _TUNE_KD
    global _TUNE_KU, _TUNE_TU, _TUNE_AMP_A, _TUNE_TICKS, _TUNE_WHY
    global _TUNE_AMP_USED, _TUNE_SPD_USED
    global _TUNE_NPER, _TUNE_DIAG, _TUNE_HZ

    _TUNE_OK = 0
    _TUNE_WHY = ""
    _TUNE_DIAG = ""
    _TUNE_TICKS = 0
    _TUNE_KP = 0.0
    _TUNE_KI = 0.0
    _TUNE_KD = 0.0
    _TUNE_AMP_USED = 0.0
    _TUNE_SPD_USED = 0.0

    if tmax < 2.0:
        tmax = 2.0
    if tmax > 30.0:
        tmax = 30.0
    if base < 20.0:
        base = 20.0
    if base > 100.0:
        base = 100.0
    if amp < 5.0:
        amp = 5.0

    # 4 光电没学过场地学习 -> 误差没法归一化，量纲和 PID巡线 差两个数量级，
    # 算出来的 Kp 填进去等于没调。这里必须先拦住。
    if not _tune_trace_on():
        if not _tune_prep_cz():
            _TUNE_WHY = "没有场地学习数据"
            _TUNE_DIAG = _tune_diag()
            return False

    # ---- 先按电压补偿把速度 / 振幅缩放好，再保证峰值不撞 100 ----
    # 原来是把 (base ± amp) 直接乘 vk 再 clamp：电池一掉压 vk 就上到 1.3，
    #   base=80 amp=32 vk=1.33 -> (149, 64) -> clamp 成 (100, 64)
    # 实际差速只剩 18，Ku 却按名义 32 算 -> Kp 高估 78%，填进去车必抖。
    # 现在用缩放后的真实值算，Ku 才对应真正发出去的方波。
    b_eff, a_eff, v, vk = _tune_plan(base, amp)
    if a_eff < _TUNE_MIN_AMP:
        _TUNE_WHY = "电压低 摆不起来"
        _TUNE_DIAG = "电压 " + _ui_f1(v / 10.0) + "V  可用振幅只剩 " + str(int(a_eff))
        return False
    _TUNE_AMP_USED = a_eff
    _TUNE_SPD_USED = b_eff

    # 实测控制频率（车还停着的时候量最干净，也顺便把阵列预热了）
    hz = _tune_hz()
    max_tick = int(tmax * hz)
    if max_tick < 200:
        max_tick = 200

    motor.SetMotor(1, 0)
    motor.SetMotor(2, 0)
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)

    # 切到进度页（把准备页的倒计时盖掉）
    _ui_head("自动整定 PID")
    _tune_prog(0, max_tick, 0, sh)

    # 初始强制给一个方向：车摆在正中（误差≈0）时，滞环会让输出保持 0，
    # 车不动 -> 误差永远不变 -> 等不到振荡。先推一下打破平衡点。
    prev_out = 1
    cand = 1              # 待确认的新方向
    cand_n = 0            # 新方向已经连续出现几拍
    peak_all = 0.0
    half = 0
    half_buf = []         # 当前半周期内的 |误差| 采样，用于取分位数当幅值
    periods = []
    peaks = []
    lost = 0
    big = 0
    tick = 0
    t_next = 200
    bad = ""

    while tick < max_tick:
        tick = tick + 1

        # 左键 = 紧急停止。车要撞墙、线缠住轮子的时候得能立刻停，
        # 不能只有拔电池一个办法。
        if tick % 20 == 0:
            if rcu.GetLeftButton():
                bad = "手动停止"
                break

        err, got = _tune_err()

        # 每 200 拍（约 1~1.5 秒）刷一次进度：太频繁会拖慢那一拍，
        # 让测出来的周期带上周期性偏差。
        if tick >= t_next:
            _tune_prog(tick, max_tick, len(periods), sh)
            t_next = tick + 200

        if not got:
            lost = lost + 1
            if lost > _TUNE_LOST:
                bad = "读不到线"
                break
            # 刚丢线：先反打方向找回来（继续朝原方向只会越跑越远）。
            # 这一段不是有效摆动，周期和峰值都清掉，不能算进 Tu。
            if lost > _TUNE_LOST_REV:
                half = 0
                half_buf = []
                out = -a_eff * prev_out
                if _tune_trace_on():
                    motor.SetMotor(1, _tune_clamp(b_eff + out))
                    motor.SetMotor(2, _tune_clamp(b_eff - out))
                else:
                    motor.SetMotor(1, _tune_clamp(b_eff - out))
                    motor.SetMotor(2, _tune_clamp(b_eff + out))
            continue
        lost = 0

        a = math.fabs(err)
        if a > peak_all:
            peak_all = a
        # 4 光电摆到线边缘时 |误差| 会瞬间擦到 98~100，单拍就判失败太容易误杀；
        # 连续 25 拍（约 0.15 秒）都这么大，才是真的冲出去了
        if a > _TUNE_MAX_A:
            big = big + 1
            if big > _TUNE_BIG_N:
                bad = "摆动太大 快脱线"
                break
        else:
            big = 0

        # 带滞环的继电器：|误差| 小于滞环宽度时保持上一次输出。
        #   不加滞环的话，误差一接近 0 输出就变 0，车会「停」在平衡点上，
        #   永远等不到振荡 —— 继电器法必须靠滞环把车推过零点。
        if err > _TUNE_HYST:
            s_raw = 1
        elif err < -_TUNE_HYST:
            s_raw = -1
        else:
            s_raw = prev_out

        # 换向去抖：连续 2 拍同向才算真换向。
        #   单拍毛刺（阵列跳变、4 光电瞬时饱和）会「假装」换向，把半周期切成
        #   碎片：Tu 被切成 3~7 拍，Ku 算出来偏大一个数量级，Kp 直接爆。
        if s_raw != prev_out:
            if s_raw == cand:
                cand_n = cand_n + 1
            else:
                cand = s_raw
                cand_n = 1
            if cand_n < 2:
                s = prev_out
            else:
                s = s_raw
        else:
            s = prev_out
            cand_n = 0

        if s != prev_out:
            # 抖振保护：两次换向只隔 3 拍以内的是噪声，不是摆动
            if half >= 3:
                periods.append(half * 2)
                peaks.append(_tune_pct(half_buf, _TUNE_PEAK_PCT))
            half = 0
            half_buf = []
            if len(periods) >= 3:
                if _tune_stable(periods, peaks):
                    break
            prev_out = s
        half = half + 1
        half_buf.append(a)

        # b_eff / a_eff 已经是电压补偿后的真实值，这里不能再乘一次 vk，
        # 否则又会撞上 100 的限幅，振幅被悄悄削掉。
        out = a_eff * s
        # ★ 两种阵列的误差符号约定是反的，输出方向必须跟着反：
        #     循迹卡：误差为正 = 线偏右 -> 左轮加速（往右追）
        #     4 光电：误差为正 = 线偏左 -> 左轮减速（往左追）
        #   弄反了就是正反馈，车会直接冲出线外，整定必然失败。
        if _tune_trace_on():
            motor.SetMotor(1, _tune_clamp(b_eff + out))
            motor.SetMotor(2, _tune_clamp(b_eff - out))
        else:
            motor.SetMotor(1, _tune_clamp(b_eff - out))
            motor.SetMotor(2, _tune_clamp(b_eff + out))

    _TUNE_TICKS = tick
    _TUNE_NPER = len(periods)
    motor.SetMotor(1, 0)
    motor.SetMotor(2, 0)

    if bad != "":
        _TUNE_WHY = bad
        if bad == "读不到线":
            # 读不到线多半是阵列没插好，把端口和 E 区状态摊出来
            _TUNE_DIAG = _tune_diag()
        return False
    if len(periods) < 3:
        if peak_all < _TUNE_MIN_A:
            _TUNE_WHY = "幅值太小 车没摆起来"
        else:
            _TUNE_WHY = "摆动没稳定"
        return False

    n = len(periods)
    tu = 0.0
    aa = 0.0
    for i in range(n - 3, n):
        tu = tu + periods[i]
        aa = aa + peaks[i]
    tu = tu / 3.0
    aa = aa / 3.0

    if aa < _TUNE_MIN_A:
        _TUNE_WHY = "幅值太小 车没摆起来"
        return False
    if tu < 8:
        _TUNE_WHY = "周期太短 是抖振不是振荡"
        return False

    ku = 4.0 * a_eff / (math.pi * aa)
    _TUNE_KU = ku
    _TUNE_TU = tu
    _TUNE_AMP_A = aa
    # 换算成 PID。
    #   Kp = 0.51*Ku  —— 比 Ziegler-Nichols 的 0.6 保守一档，比 Tyreus-Luyben 的 0.45
    #                   积极一档。实测（双积分器 + 2 拍延迟 + 阻尼的仿真对象）：
    #                   继电器法测出的 Ku 比真实临界值高约 12%，所以 0.51 实际落在
    #                   临界值的 75% 左右，既有响应又不会左右晃。
    #   Ti = Tu/2    —— ZN 的标准值，积分只做慢速纠偏
    #   Td = Tu/8    —— ZN 的标准值
    _TUNE_KP = 0.51 * ku
    _TUNE_KI = _TUNE_KP / (tu / 2.0)
    _TUNE_KD = _TUNE_KP * (tu / 8.0)
    _TUNE_OK = 1
    return True


def _tune_beep(n):
    # 成功一声 / 失败三声
    for i in range(n):
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.06)
        rcu.SetInBeep(0)
        rcu.SetWaitForTime(0.10)


def _tune_sy(y, sh):
    # 版式按 320 高的屏排；M6 只有 240 高，把 30~290 等比压到 30~210
    if sh >= 280:
        return y
    return 30 + (y - 30) * 180 // 260


def _tune_arr_name():
    if _tune_trace_on():
        return "循迹卡"
    return "4 光电"


def _tune_advice(why):
    # 失败原因 -> 一句能直接照做的建议（比只报「失败」有用）
    if why == "手动停止":
        return "已停下 摆好再跑一次"
    if why == "电压低 摆不起来":
        return "换电池 或 提高速度"
    if why == "读不到线":
        return "检查循迹卡端口 和 线色"
    if why == "摆动太大 快脱线":
        return "减小振幅 或 降低速度"
    if why == "幅值太小 车没摆起来":
        return "加大振幅 或 提高速度"
    if why == "摆动没稳定":
        return "加长最长时间 或 降低速度"
    if why == "周期太短 是抖振不是振荡":
        return "降低速度 让摆幅变大"
    if why == "没有场地学习数据":
        return "先跑场地学习 再试"
    return "换一段直道 再试一次"


def _tune_prog(tick, mx, nper, sh):
    # 运行中的进度页：每 200 拍刷一次，避免拖慢控制循环
    # 秒数用实测频率换算，和实际经过的时间对得上
    hz = _TUNE_HZ
    if hz <= 0.0:
        hz = 200.0
    pct = tick * 100 // mx
    if pct > 100:
        pct = 100
    rcu.SetDisplayStringXY(8, _tune_sy(44, sh), _ui_pad("整定中 已摆 " + str(nper) + " 个周期", 20), _UI_C_HI, 0x0000, 0)
    _ui_bar(_tune_sy(78, sh), pct, sh)
    rcu.SetDisplayStringXY(8, _tune_sy(98, sh), _ui_pad("已用 " + _ui_f1(tick / hz) + " / " + _ui_f1(mx / hz) + " 秒", 20), _UI_C_DIM, 0x0000, 0)


def _tune_show(sh, hold):
    hz = _TUNE_HZ
    if hz <= 0.0:
        hz = 200.0
    if _TUNE_OK == 1:
        _ui_head("整定完成")
        rcu.SetDisplayStringXY(8, _tune_sy(40, sh), "Kp = " + _tune_fmt3(_TUNE_KP), _UI_C_OK, 0x0000, 0)
        # Ki 常常是 0.000x 级，4 位小数还显示成 0.0000 就直接告诉用户「填 0」，
        # 省得他以为自己算错了
        if _TUNE_KI < 0.00005:
            ki_s = "Ki = " + _tune_fmt4(_TUNE_KI) + " (填0)"
        else:
            ki_s = "Ki = " + _tune_fmt4(_TUNE_KI)
        rcu.SetDisplayStringXY(8, _tune_sy(78, sh), ki_s, _UI_C_OK, 0x0000, 0)
        rcu.SetDisplayStringXY(8, _tune_sy(116, sh), "Kd = " + _tune_fmt3(_TUNE_KD), _UI_C_OK, 0x0000, 0)
        _ui_rule(_tune_sy(154, sh))
        rcu.SetDisplayStringXY(8, _tune_sy(166, sh), "Ku " + _tune_fmt3(_TUNE_KU) + "   Tu " + str(int(_TUNE_TU)) + " 拍", _UI_C_DIM, 0x0000, 0)
        rcu.SetDisplayStringXY(8, _tune_sy(192, sh), "幅值 " + _tune_fmt3(_TUNE_AMP_A) + "   振幅 " + str(int(_TUNE_AMP_USED)), _UI_C_DIM, 0x0000, 0)
        rcu.SetDisplayStringXY(8, _tune_sy(218, sh), "用时 " + _ui_f1(_TUNE_TICKS / hz) + " 秒", _UI_C_DIM, 0x0000, 0)
        _ui_rule(_tune_sy(244, sh))
        # 参数表里 4 光电是 0.01~0.8、循迹卡是 0.01~0.02。跑出这个范围多半是
        # 幅值测偏了（车没真摆起来 / 阵列读数在跳），重跑一次比硬填靠谱。
        if _TUNE_KP > 3.0 or _TUNE_KP < 0.0005:
            rcu.SetDisplayStringXY(8, _tune_sy(254, sh), "Kp 偏出常见范围 建议重跑", _UI_C_HI, 0x0000, 0)
        else:
            rcu.SetDisplayStringXY(8, _tune_sy(254, sh), _tune_arr_name() + "  " + ("白线" if _TUNE_WHITE == 1 else "黑线") + "  填进参数表", _UI_C_HI, 0x0000, 0)
        _tune_beep(1)
    else:
        _ui_head("整定失败")
        rcu.SetDisplayStringXY(8, _tune_sy(40, sh), "原因 " + _TUNE_WHY, _UI_C_BAD, 0x0000, 0)
        if _TUNE_DIAG != "":
            # 没数据这类问题，把卡里实际存的东西摊出来，比「失败」两个字有用
            rcu.SetDisplayStringXY(8, _tune_sy(68, sh), _TUNE_DIAG, _UI_C_DIM, 0x0000, 0)
        else:
            rcu.SetDisplayStringXY(8, _tune_sy(68, sh), "已摆 " + str(_TUNE_NPER) + " 个周期   用时 " + _ui_f1(_TUNE_TICKS / hz) + " 秒", _UI_C_DIM, 0x0000, 0)
        _ui_rule(_tune_sy(96, sh))
        # 建议和原因合成一行：M6 上分两行会挤在一起
        rcu.SetDisplayStringXY(8, _tune_sy(112, sh), "建议 " + _tune_advice(_TUNE_WHY), _UI_C_HI, 0x0000, 0)
        _tune_beep(3)
    if hold == 1:
        _ui_foot("点屏幕继续", sh)
        _tune_hold()


def autotune_pid(spd, amp, tmax, white, sh, hold):
    # 积木入口。
    #   spd   = 整定时的基础速度（建议填比赛速度）
    #   amp   = 差速振幅
    #   tmax  = 最长秒数
    #   white = 1 白线 / 0 黑线
    global _TUNE_WHITE, _TUNE_WHY, _TUNE_DIAG, _TUNE_OK, _TUNE_TICKS, _TUNE_NPER
    if white == 1:
        _TUNE_WHITE = 1
    else:
        _TUNE_WHITE = 0

    if spd < 20:
        spd = 20
    if spd > 100:
        spd = 100
    # 振幅超过「速度 - 8」时内轮会反转，提前告诉用户实际会用多少
    use_amp = amp
    if use_amp > spd - 8:
        use_amp = spd - 8
    if use_amp < 5:
        use_amp = 5

    # 先判断这次用的是哪种阵列（E007 没记录时靠数据自己认），
    # 准备页上直接写出来 —— 认错了能当场看见，不用等整定失败。
    _tune_detect()
    arr = _tune_arr_name()

    # 4 光电没有场地学习数据就别倒计时了：直接跳失败页，
    # 省得用户盯着「3 秒后开始」等完才发现白跑一趟。
    if not _tune_trace_on():
        if not _tune_prep_cz():
            _TUNE_OK = 0
            _TUNE_WHY = "没有场地学习数据"
            _TUNE_DIAG = _tune_diag()
            _TUNE_TICKS = 0
            _TUNE_NPER = 0
            _tune_show(sh, hold)
            return False

    # ---- 准备页：把这次的参数摊开写清楚，再留 3 秒松手 ----
    # 显示的是电压补偿之后真正会发出去的速度 / 振幅，和 _tune_loop 里用同一份
    # （都走 _tune_plan），不会出现「屏幕上写 32、实际只发 20」的落差。
    b_use, a_use, v, vk = _tune_plan(spd, use_amp)
    if v > 0:
        vs = _ui_f1(v / 10.0) + "V"
    else:
        vs = "--"
    _ui_head("自动整定 PID")
    rcu.SetDisplayStringXY(8, _tune_sy(36, sh), arr + "    " + ("白线" if _TUNE_WHITE == 1 else "黑线"), _UI_C_TXT, 0x0000, 0)
    c_speed = _UI_C_TXT
    if a_use < use_amp - 0.5:
        # 电压补偿把基础速度顶上去了，振幅只能压小：黄字提醒，
        # 免得用户以为程序没听他的参数。
        # 速度这里仍显示用户填的值 —— 电压补偿的目的就是让实际车速保持在那个值，
        # 显示补偿后的 87 反而会让人以为「我填的 60 被改了」。
        c_speed = _UI_C_HI
    rcu.SetDisplayStringXY(8, _tune_sy(60, sh), "速度 " + str(int(spd)) + "    振幅 " + str(int(a_use)), c_speed, 0x0000, 0)
    if v > 0 and v < 60:
        rcu.SetDisplayStringXY(8, _tune_sy(84, sh), "最长 " + _ui_f1(tmax) + " 秒   电压 " + vs + " 偏低", _UI_C_HI, 0x0000, 0)
    else:
        rcu.SetDisplayStringXY(8, _tune_sy(84, sh), "最长 " + _ui_f1(tmax) + " 秒   电压 " + vs, _UI_C_TXT, 0x0000, 0)
    _ui_rule(_tune_sy(106, sh))
    rcu.SetDisplayStringXY(8, _tune_sy(118, sh), "把车放在直道上 对准线", _UI_C_HI, 0x0000, 0)
    rcu.SetDisplayStringXY(8, _tune_sy(142, sh), "松手 车会自己左右摆", _UI_C_HI, 0x0000, 0)
    rcu.SetDisplayStringXY(8, _tune_sy(166, sh), "整定中不要碰车", _UI_C_DIM, 0x0000, 0)
    _ui_rule(_tune_sy(192, sh))
    rcu.SetDisplayStringXY(8, _tune_sy(204, sh), "完成后显示 Kp / Ki / Kd", _UI_C_OK, 0x0000, 0)
    for i in range(3, 0, -1):
        rcu.SetDisplayStringXY(8, _tune_sy(236, sh), _ui_pad(str(i) + " 秒后开始", 14), _UI_C_TITLE, 0x0000, 0)
        rcu.SetWaitForTime(1.0)

    ok = _tune_loop(amp, tmax, spd, sh)
    _tune_show(sh, hold)
    return ok
`;

        /**
         * 舵机转到指定角度底层。平台上有三种舵机，驱动函数完全不同，
         * 积木第一个下拉就是选类型：
         *
         *   0 数字舵机 9520 / 9528（IIC 磁编码，0~359 度，能读回角度）
         *       servo.SetMagneticServoDegreeSpeed(端口, 角度, 速度)
         *   1 小型舵机 9524（0~270 度，360 释放，只能给时间）
         *       servo.SetSeeringEngineTime(端口, 角度, 毫秒)
         *   2 180 度舵机（0~180 度，220 释放，只能给时间）
         *       servo.SetServoTime(端口, 角度, 毫秒)
         *
         * 9520 和 9528 是同一套精简指令集，Python 接口一模一样，合并成一个选项。
         *
         * 「等它转到位」：
         *   数字舵机  轮询 servo.GetMagneticServoDegree(端口)，真到位才往下走，
         *             并带两个保护（官方 shuziduoji 同款），机构挡住也不会卡死：
         *               堵转：0.3 秒内角度几乎不动 -> 判定卡住
         *               超时：最多等 _SERVO_TIMEOUT 秒    -> 判定卡住
         *   另外两种  没有角度反馈，按额定 0.16 秒 / 60 度 算出这次要转多久，等这么久
         * 计时用「拍数」而不是 time 模块，避免多引一个依赖。
         *
         * 「转向」只对数字舵机有意义：控制器下发的只是「目标角度 + 时间」，
         * 方向由舵机固件按最短路径自己选，跨 0 度时容易从另一侧绕到机构限位上，
         * 看起来就是「往反方向转然后卡死」。所以这里按 90 度一步拆开走，
         * 每步的最短路径就等于要它走的方向；真卡住了还会退一步换方向再绕一次。
         */
        const SERVO_CORE = `
# ============================================================
#  舵机转到指定角度  —— 由「数据测试」扩展自动生成
#
#  三种舵机，驱动函数各不相同，积木第一个下拉选类型：
#    数字舵机 9520 / 9528   servo.SetMagneticServoDegreeSpeed(端口, 角度, 速度)
#                           IIC 磁编码，0~359 度，能读回当前角度
#    小型舵机 9524          servo.SetSeeringEngineTime(端口, 角度, 毫秒)
#                           0~270 度，360 = 释放（没有速度参数，只能给时间）
#    180 度舵机             servo.SetServoTime(端口, 角度, 毫秒)
#                           0~180 度，220 = 释放（同上，只能给时间）
#
#  「等它转到位」：
#    数字舵机  轮询 servo.GetMagneticServoDegree(端口)，真到位才往下走，
#              带堵转 / 超时保护，机构挡住也不会把程序卡死
#    另外两种  读不到角度，按额定 0.16 秒 / 60 度 算出行程时间后等这么久
#
#  数字舵机的「转向」：
#    控制器下发的是「目标角度 + 时间」，方向由舵机自己按最短路径选。
#    一步跨太远（尤其跨 0 度）时它会从另一侧绕，撞上限位就卡死。
#    所以这里拆成每步不超过 90 度，并按选的方向走；卡住了会退一步再绕。
# ============================================================

_SERVO_TICK = 0.02          # 轮询间隔（秒）
_SERVO_TIMEOUT = 15.0       # 最多等多少秒
_SERVO_TOL = 2              # 差 2 度以内算到位（官方堵转判据也用 2 度）
_SERVO_STALL = 0.3          # 多久没动算堵转（秒）

_SERVO_DIGITAL = 0          # 数字舵机 9520 / 9528
_SERVO_SMALL = 1            # 小型舵机 9524
_SERVO_180 = 2              # 180 度舵机

_SERVO_MAX = [359, 270, 180]        # 每种舵机允许的最大角度
_SERVO_FREE = [360, 360, 220]       # 释放角度（数字舵机没有释放角，占位）
_SERVO_MS60 = 160                   # 模拟舵机额定 0.16 秒 / 60 度
_SERVO_STEP = 90                    # 数字舵机每步最多转多少度（防止从另一侧绕远路）

# 每个端口上一次指令的角度：模拟舵机读不到当前角度，只能靠这个估行程
_SERVO_LAST = [135, 135, 135, 135, 135, 135, 135, 135]


def _servo_beep():
    # 双短声：和平台其它积木「动作没成功」的提示一致
    for _i in range(2):
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.05)
        rcu.SetInBeep(0)
        rcu.SetWaitForTime(0.05)


def _servo_diff(a, b):
    # 角度是圆的：350 度和 10 度只差 20 度，不能直接相减
    d = (a - b) % 360
    if d > 180:
        d = 360 - d
    return d


def _servo_fix(kind, angle):
    # 越界角度按上限截断，免得机构顶到限位；释放角度原样放过
    if kind == _SERVO_DIGITAL:
        return angle % 360
    if angle == _SERVO_FREE[kind]:
        return angle
    if angle < 0:
        angle = 0
    if angle > _SERVO_MAX[kind]:
        angle = _SERVO_MAX[kind]
    return angle


def _servo_ms(port, angle, speed):
    # 模拟舵机没有速度参数，只能给「转多久」：
    # 按额定 0.16 秒 / 60 度 折算，转得越远、速度越慢，时间越长
    last = _SERVO_LAST[port - 1]
    d = angle - last
    if d < 0:
        d = -d
    if d < 3:
        d = 3
    ms = int(d * _SERVO_MS60 * 100 / (60 * speed))
    if ms < 30:
        ms = 30
    if ms > 5000:
        ms = 5000
    _SERVO_LAST[port - 1] = angle
    return ms


def _servo_wait_degree(port, angle):
    # 数字舵机：真等它转到角度（带堵转 / 超时保护）
    max_n = int(_SERVO_TIMEOUT / _SERVO_TICK)
    stall_max = int(_SERVO_STALL / _SERVO_TICK)
    stall_n = 0
    n = 0
    last = servo.GetMagneticServoDegree(port)
    while n < max_n:
        rcu.SetWaitForTime(_SERVO_TICK)
        n = n + 1
        cur = servo.GetMagneticServoDegree(port)
        if _servo_diff(cur, angle) <= _SERVO_TOL:
            return True
        stall_n = stall_n + 1
        if stall_n >= stall_max:
            if _servo_diff(cur, last) <= _SERVO_TOL:
                return False        # 卡住了：被机构挡住 / 舵机线没插上
            last = cur
            stall_n = 0
    return False                    # 超时


def _servo_norm(a):
    # 角度收进 0~359。C 里负数取模还是负数，这里兜一下
    a = a % 360
    if a < 0:
        a = a + 360
    return a


def _servo_dir_pick(port, target, direction):
    # 返回 1 = 正转（角度变大），2 = 反转（角度变小）
    if direction == 1:
        return 1
    if direction == 2:
        return 2
    # 自动：哪边近走哪边
    cur = _servo_norm(servo.GetMagneticServoDegree(port))
    if _servo_norm(target - cur) <= 180:
        return 1
    return 2


def _servo_move(port, target, speed, direction, wait):
    # 分步走，每步不超过 _SERVO_STEP 度。
    #
    # 为什么要拆步：控制器下发的是「目标角度 + 运动时间」，方向由舵机自己
    # 按最短路径选。一步跨得远（尤其是跨 0 度）时，它会从另一侧绕过去，
    # 那一侧要是正好顶着机构限位，就变成「往反方向转然后卡死」。
    # 拆成小步以后，每步的最短路径都等于我们要它走的方向。
    #
    # 顺带修掉控制器的一个毛病：它用 abs(目标 - 当前) 算运动时间，
    # 跨 0 度时会把 20 度当成 340 度，速度就完全不对了；拆步后每步都短，算得准。
    if int(wait) != 1:
        # 发完就继续的用法不看路径，一次下发最省事
        servo.SetMagneticServoDegreeSpeed(port, target, speed)
        return True
    cur = _servo_norm(servo.GetMagneticServoDegree(port))
    if direction == 1:
        left = _servo_norm(target - cur)
    else:
        left = _servo_norm(cur - target)
    if left == 0:
        return True
    while left > 0:
        step = left
        if step > _SERVO_STEP:
            step = _SERVO_STEP
        if direction == 1:
            cur = _servo_norm(cur + step)
        else:
            cur = _servo_norm(cur - step)
        servo.SetMagneticServoDegreeSpeed(port, cur, speed)
        if not _servo_wait_degree(port, cur):
            return False
        left = left - step
    return True


def _servo_rescue(port, target, speed, tried):
    # 堵转自救：刚才那个方向顶住了，先慢慢往「另一个方向」蹭 15 度把力卸掉，
    # 再按另一个方向绕到目标（这边不通，往往那边就通了）
    cur = _servo_norm(servo.GetMagneticServoDegree(port))
    if _servo_diff(cur, target) <= _SERVO_TOL:
        return True
    alt = 1
    if tried == 1:
        alt = 2
    back = _servo_norm(cur + 15)
    if alt == 2:
        back = _servo_norm(cur - 15)
    servo.SetMagneticServoDegreeSpeed(port, back, 40)
    rcu.SetWaitForTime(0.35)
    return _servo_move(port, target, speed, alt, 1)


def servo_angle(kind, port, angle, speed, direction, wait):
    # kind：0 数字舵机 9520/9528，1 小型舵机 9524，2 180 度舵机
    # port：数字舵机填 P1~P8；小型舵机 / 180 度舵机填通道 1~3
    #       （E6 是 P4~P6，M6 是 P3~P5，C6 是 P2~P4）
    # angle：数字 0~359；小型 0~270（360 释放）；180 度 0~180（220 释放）
    # speed：0~100。数字舵机直接下发给舵机；另外两种折算成转动时间
    # direction：0 自动（走最短的一边）1 正转（角度变大）2 反转（角度变小）
    #       只有数字舵机用得上，另外两种是普通舵机，方向由机械位置决定
    # wait = 1：等它转到位再往下走；0：发完命令立刻往下走
    # 返回 True = 已到位 / 没等；False = 堵转或超时（已双短声，只有数字舵机有）
    port = int(port)
    if port < 1:
        port = 1
    if port > 8:
        port = 8
    kind = int(kind)
    if kind < 0:
        kind = 0
    if kind > 2:
        kind = 2
    angle = _servo_fix(kind, int(angle))
    speed = int(speed)
    if speed <= 0:
        speed = 70
    if speed > 100:
        speed = 100

    if kind == _SERVO_DIGITAL:
        d = _servo_dir_pick(port, angle, int(direction))
        if _servo_move(port, angle, speed, d, wait):
            return True
        # 顶住了：退一步卸力，再换另一个方向绕一次
        if _servo_rescue(port, angle, speed, d):
            return True
        _servo_beep()
        return False

    if angle == _SERVO_FREE[kind]:
        # 释放：舵机失电，位置就不确定了，下次按中间位置估行程
        if kind == _SERVO_SMALL:
            servo.SetSeeringEngine(port, angle)
        else:
            servo.SetServo(port, angle)
        _SERVO_LAST[port - 1] = 135
        return True

    ms = _servo_ms(port, angle, speed)
    if kind == _SERVO_SMALL:
        servo.SetSeeringEngineTime(port, angle, ms)
    else:
        servo.SetServoTime(port, angle, ms)
    if int(wait) == 1:
        # 时间给短了舵机会满速跑过去，多留 60ms 余量
        rcu.SetWaitForTime(ms / 1000.0 + 0.06)
    return True


def servo_release(kind):
    # 释放所有舵机：输出扭矩消失，可以用手掰动机构
    #   数字舵机  SetMagneticServoMotor(端口, 0)   P1~P8
    #   小型舵机  SetSeeringEngine(端口, 360)      通道 1~3
    #   180 度舵机 SetServo(端口, 220)             通道 1~3
    kind = int(kind)
    if kind < 0:
        kind = 0
    if kind > 2:
        kind = 2
    if kind == _SERVO_DIGITAL:
        servo.SetMagneticServoMotor(1, 0)
        servo.SetMagneticServoMotor(2, 0)
        servo.SetMagneticServoMotor(3, 0)
        servo.SetMagneticServoMotor(4, 0)
        servo.SetMagneticServoMotor(5, 0)
        servo.SetMagneticServoMotor(6, 0)
        servo.SetMagneticServoMotor(7, 0)
        servo.SetMagneticServoMotor(8, 0)
        return True
    # 模拟舵机只有 3 个通道
    for i in range(1, 4):
        if kind == _SERVO_SMALL:
            servo.SetSeeringEngine(i, _SERVO_FREE[_SERVO_SMALL])
        else:
            servo.SetServo(i, _SERVO_FREE[_SERVO_180])
        # 松开后位置未知，下次转角度按中间位置估行程
        _SERVO_LAST[i - 1] = 135
    return True
`;

        return {
            Python: {
                block_ZBtSNzlYrFppaVxQtmWO: function (block) {
                    ScratchBlocks.Python.Import("servo");
                    ScratchBlocks.Python.Import("rcu");

                    // 释放也要按舵机类型走：三种舵机的释放指令不一样
                    // 老工程没有这个字段，缺省按数字舵机走，行为不变
                    const kind = block.getFieldValue("RELEASE_TYPE") || "0";

                    ScratchBlocks.Python.functionNames_["释放所有舵机"] =
                        SERVO_CORE;

                    return "servo_release(" + kind + ")\r\n";
                },
                block_vFKdnEQUZCVetfTBMaFH: function (block) {
                    ScratchBlocks.Python.Import("servo");
                    ScratchBlocks.Python.Import("rcu");

                    const ports = String(
                        block.getFieldValue("menu_KmTtvwKsxqccPDNHoIPt") ||
                            "12345678"
                    );

                    // ---- 版式 ----
                    // 8 个端口按「P1 P2 / P3 P4 / P5 P6 / P7 P8」两列配对，
                    // 4 行正好铺满竖屏，不会像原来那样行距 70px 却只有 16px 字高。
                    // 只选了一部分端口时，对应的格子空着，位置仍然固定 ——
                    // 看习惯了就不用每次重新找 P几 在哪。
                    const isM6 =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6";
                    const SH = isM6 ? 240 : 320;
                    const COLS = [16, 136]; // 两列的左边界
                    const TOP = isM6 ? 40 : 52; // 第一行的 y
                    const DY = isM6 ? 42 : 58; // 行距

                    const draws = [];
                    for (let i = 1; i <= 8; i++) {
                        if (!ports.includes(String(i))) continue;
                        const x = COLS[(i - 1) % 2];
                        const y = TOP + Math.floor((i - 1) / 2) * DY;
                        draws.push(
                            `rcu.SetDisplayStringXY(${x}, ${y}, "P${i}" + _ui_i(servo.GetMagneticServoDegree(${i}), 4) + "°", _UI_C_TXT, 0x0000, 0)`
                        );
                    }
                    if (draws.length === 0) draws.push("pass");

                    const initLines = [];
                    for (let i = 1; i <= 8; i++) {
                        initLines.push(`servo.SetMagneticServoMotor(${i}, 0)`);
                    }
                    // 标题栏 / 底栏只画一次，跟着初始化走
                    initLines.push('_ui_head("舵机角度")');
                    initLines.push('_ui_foot("8 路 · 实时刷新", ' + SH + ")");

                    const ind = (arr, n) =>
                        arr.map((l) => "    ".repeat(n) + l).join("\n");
                    const Py = ScratchBlocks.Python;

                    Py.functionNames_["界面工具"] = UI_CORE;

                    if (inPanel()) {
                        // 面板内：定义「每帧刷新」函数（只画数值，不画标题），
                        // 并把初始化 + 注册语句交给任务体
                        const frameName = "_p_frame_angles_" + ports;
                        Py.functionNames_["面板-舵机角度刷新-" + ports] =
                            "\ndef " +
                            frameName +
                            "():\n" +
                            ind(draws, 1) +
                            "\n";

                        return (
                            initLines.map((l) => l + "\r\n").join("") +
                            "_p_live.append(" +
                            frameName +
                            ")\r\n"
                        );
                    }

                    // 面板外：独立死循环显示（加 0.05 秒节拍，不再全速刷屏）
                    Py.functionNames_["显示舵机角度"] =
                        "\ndef show_angles():\n" +
                        ind(initLines, 1) +
                        "\n    while True:\n" +
                        ind(draws, 2) +
                        "\n        rcu.SetWaitForTime(0.05)\n";

                    return `show_angles()\r\n`;
                },
                block_MtKpWnQeRbXyZvLhJsDf: function (block) {
                    ScratchBlocks.Python.Import("motor");
                    ScratchBlocks.Python.Import("rcu");

                    const Py = ScratchBlocks.Python;
                    const ind = (arr, n) =>
                        arr.map((l) => "    ".repeat(n) + l).join("\n");

                    const isM6 =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6";
                    const SH = isM6 ? 240 : 320;
                    // 单列四行：标签左对齐、数值右对齐到同一列，
                    // 位数从 4 位变 1 位时数字不会左右跳（原来是四个角各一个，中间空一大片）。
                    const TOP = isM6 ? 40 : 44;
                    const DY = isM6 ? 30 : 36;
                    const X_LAB = 12; // 标签
                    const X_VAL = 148; // 6 位数字右对齐（48px 宽，到 196 结束）
                    const Y_RULE = isM6 ? 158 : 192; // 四路 / 平均之间的分隔线
                    const Y_AVG = isM6 ? 166 : 204;
                    const Y_DIF = isM6 ? 192 : 240;

                    const reset = [
                        "motor.SetMotorCode(1)",
                        "motor.SetMotorCode(2)",
                        "motor.SetMotorCode(3)",
                        "motor.SetMotorCode(4)",
                    ];

                    const draws = [];
                    for (let i = 1; i <= 4; i++) {
                        const y = TOP + (i - 1) * DY;
                        draws.push(
                            `rcu.SetDisplayStringXY(${X_LAB}, ${y}, "M${i}", _UI_C_TXT, 0x0000, 0)`
                        );
                        draws.push(
                            `rcu.SetDisplayStringXY(${X_VAL}, ${y}, _ui_i(motor.GetMotorCode(${i}), 6), _UI_C_TXT, 0x0000, 0)`
                        );
                    }

                    // 平均值：判断左右轮是不是一致，比单看四个数直观
                    const avgDraw = (varName) => [
                        `rcu.SetDisplayStringXY(${X_LAB}, ${Y_AVG}, "M1+M2 平均", _UI_C_HI, 0x0000, 0)`,
                        `rcu.SetDisplayStringXY(${X_VAL}, ${Y_AVG}, _ui_i(${varName}, 6), _UI_C_HI, 0x0000, 0)`,
                    ];
                    // 差值：直线跑偏时先看这一行，不为 0 就是左右轮不一致
                    const difDraw = [
                        `rcu.SetDisplayStringXY(${X_LAB}, ${Y_DIF}, "M1-M2 差值", _UI_C_DIM, 0x0000, 0)`,
                        `rcu.SetDisplayStringXY(${X_VAL}, ${Y_DIF}, _ui_i(motor.GetMotorCode(1) - motor.GetMotorCode(2), 6), _UI_C_DIM, 0x0000, 0)`,
                    ];

                    const initLines = reset.concat([
                        '_ui_head("马达编码")',
                        '_ui_foot("左键 编码清零", ' + SH + ")",
                        "rcu.SetLCDRectangle2(0, " + Y_RULE + ", 238, 1, 1, _UI_LINE)",
                    ]);

                    Py.functionNames_["界面工具"] = UI_CORE;

                    if (inPanel()) {
                        // 面板内：定义「每帧刷新」函数，初始化 + 注册交给任务体
                        Py.functionNames_["面板-马达编码刷新"] =
                            "\ndef _p_frame_motor_code():\n" +
                            "    if rcu.GetLeftButton():\n" +
                            ind(reset, 2) +
                            "\n    _p_avg = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                            ind(draws.concat(avgDraw("_p_avg"), difDraw), 1) +
                            "\n";

                        return (
                            initLines.map((l) => l + "\r\n").join("") +
                            "_p_live.append(_p_frame_motor_code)\r\n"
                        );
                    }

                    // 面板外：独立死循环显示
                    Py.functionNames_["显示马达编码值"] =
                        "\ndef show_motor_code():\n" +
                        ind(initLines, 1) +
                        "\n    while True:\n" +
                        "        if rcu.GetLeftButton():\n" +
                        ind(reset, 3) +
                        "\n        avg = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                        ind(draws.concat(avgDraw("avg"), difDraw), 2) +
                        "\n        rcu.SetWaitForTime(0.1)\n";

                    return `show_motor_code()\r\n`;
                },
                block_TnPvQmWsXrZkLdBfJhGc: function (block) {
                    ScratchBlocks.Python.Import("rcu");

                    const Py = ScratchBlocks.Python;

                    // ---- 按控制器选布局 ----
                    // M6      320 x 240 横屏 -> 6 格，3 列 x 2 行（每格接近正方形）
                    // E6/E7   240 x 320 竖屏 -> 8 格，2 列 x 4 行
                    const devSel = String(block.getFieldValue("PANEL_DEV") || "0");
                    let isM6;
                    if (devSel === "1") isM6 = true;
                    else if (devSel === "2") isM6 = false;
                    else
                        isM6 =
                            TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6";

                    const SW = isM6 ? 320 : 240; // 屏宽
                    const SH = isM6 ? 240 : 320; // 屏高
                    const N = isM6 ? 6 : 8; // 任务格数
                    const COLS = isM6 ? 3 : 2;
                    const ROWS = isM6 ? 2 : 4;
                    const TITLE_H = 30; // 顶部标题栏高度
                    const CW = Math.floor(SW / COLS); // 单格宽
                    const CH = Math.floor((SH - TITLE_H) / ROWS); // 单格高

                    // 实测：y 较小的一端是屏幕上方（M6 与 E6 一致）。
                    // PANEL_DIR = "2"（默认）-> 任务1 排在上方；"1" -> 任务1 排在下方。
                    // 逻辑沿用原坐标，只把下拉标签改正，已保存的项目视觉不会跳变。
                    const firstAtTop =
                        String(block.getFieldValue("PANEL_DIR") || "2") === "2";

                    // 这块屏是 8x16 的 ASCII / 16x16 的中文，用来算居中偏移
                    const textW = function (s) {
                        let w = 0;
                        for (let k = 0; k < s.length; k++) {
                            w += s.charCodeAt(k) > 127 ? 16 : 8;
                        }
                        return w;
                    };

                    const centers = []; // 格子中心（触摸判定用）
                    const texts = []; // 文字左下角（绘制用）
                    const rects = []; // 格子矩形 [x, y, 宽, 高]
                    const names = [];
                    const edgeC = [];
                    const textC = [];
                    for (let i = 0; i < N; i++) {
                        const col = i % COLS;
                        const rowRaw = Math.floor(i / COLS);
                        const row = firstAtTop ? rowRaw : ROWS - 1 - rowRaw;
                        centers.push([
                            col * CW + Math.floor(CW / 2),
                            row * CH + Math.floor(CH / 2),
                        ]);
                        // 每格内缩 2px，留出格间缝隙
                        rects.push([col * CW + 2, row * CH + 2, CW - 4, CH - 4]);
                        const last = i === N - 1;
                        const label = last
                            ? "任务" + N + " 全部"
                            : "任务" + (i + 1);
                        names.push(label);
                        texts.push([
                            col * CW + Math.floor((CW - textW(label)) / 2),
                            row * CH + Math.floor((CH - 16) / 2),
                        ]);
                        // 最后一格是「全部执行」，用绿色区分
                        edgeC.push(last ? "0x07E0" : "0x4208");
                        textC.push(last ? "0x07E0" : "0xFFFF");
                    }

                    // N 个子堆栈 -> N 个任务函数（SUBSTACK、SUBSTACK2 ...）
                    // 生成期间抬高 panelDepth：显示类积木会输出「每帧刷新」形式
                    const bodies = [];
                    for (let i = 1; i <= N; i++) {
                        const inputName = i === 1 ? "SUBSTACK" : "SUBSTACK" + i;
                        panelDepth++;
                        let body = Py.statementToCode(block, inputName);
                        panelDepth--;
                        if (!body || !body.trim()) body = Py.INDENT + "pass\n";
                        bodies.push(Py.addIndentation(body));
                    }
                    // 任务函数内若用到变量，需要 global 声明（与自定义积木一致）
                    // 注意：Globals() 自身已带一层缩进，这里再补一层，
                    // 并去掉 def 行尾残留的空白
                    const globalsRaw = Py.Globals();
                    const globalsLine = globalsRaw
                        ? Py.addIndentation(globalsRaw).replace(
                              /^[ \t]*\n/,
                              "\n"
                          )
                        : "";

                    const taskDefs = bodies.map(function (body, idx) {
                        return (
                            "    def _p_task" +
                            (idx + 1) +
                            "():" +
                            globalsLine +
                            "\n" +
                            body
                        );
                    });

                    const num = function (arr) {
                        return (
                            "[" +
                            arr
                                .map(function (v) {
                                    return Array.isArray(v)
                                        ? "(" + v.join(", ") + ")"
                                        : v;
                                })
                                .join(", ") +
                            "]"
                        );
                    };
                    const quoted = function (arr) {
                        return (
                            "[" +
                            arr
                                .map(function (s) {
                                    return '"' + s + '"';
                                })
                                .join(", ") +
                            "]"
                        );
                    };

                    const I = "    "; // task_panel 函数体的一层缩进
                    const L = [];
                    L.push(I + "_p_centers = " + num(centers));
                    L.push(I + "_p_texts = " + num(texts));
                    L.push(I + "_p_rects = " + num(rects));
                    L.push(I + "_p_names = " + quoted(names));
                    L.push(I + "_p_ec = " + num(edgeC));
                    L.push(I + "_p_tc = " + num(textC));
                    L.push(I + "_p_n = " + N);
                    // _p_live = 本次选中的任务注册的「每帧刷新」函数列表
                    L.push(I + "_p_live = []");
                    L.push("");
                    L.push(I + "def _p_draw_panel():");
                    L.push(I + "    rcu.SetLCDClear(0x0000)");
                    L.push(I + "    for _p_i in range(_p_n):");
                    L.push(I + "        _p_r = _p_rects[_p_i]");
                    L.push(
                        I +
                            "        rcu.SetLCDRectangle2(_p_r[0], _p_r[1], _p_r[2], _p_r[3], 1, _p_ec[_p_i])"
                    );
                    L.push(
                        I +
                            "        rcu.SetDisplayStringXY(_p_texts[_p_i][0], _p_texts[_p_i][1], _p_names[_p_i], _p_tc[_p_i], 0x0000, 0)"
                    );
                    // 顶部标题栏：一条分隔线 + 标题 + 操作提示
                    L.push(
                        I +
                            "    rcu.SetLCDRectangle2(0, " +
                            (SH - TITLE_H) +
                            ", " +
                            (SW - 2) +
                            ", 1, 1, 0x4208)"
                    );
                    L.push(
                        I +
                            "    rcu.SetDisplayStringXY(8, " +
                            (SH - TITLE_H + 10) +
                            ', "任务面板", 0x07FF, 0x0000, 0)'
                    );
                    L.push(
                        I +
                            "    rcu.SetDisplayStringXY(" +
                            (SW - 72) +
                            ", " +
                            (SH - TITLE_H + 10) +
                            ', "点击执行", 0x8410, 0x0000, 0)'
                    );
                    L.push("");
                    L.push(I + "_p_draw_panel()");
                    L.push(I + "while True:");
                    L.push(I + "    if rcu.GetTouchScreen():");
                    L.push(I + "        _p_x = rcu.GetTouchScreenX()");
                    L.push(I + "        _p_y = rcu.GetTouchScreenY()");
                    L.push(I + "        while rcu.GetTouchScreen():");
                    L.push(I + "            rcu.SetWaitForTime(0.05)");
                    // 找最近的格子
                    L.push(I + "        _p_sel = 0");
                    L.push(I + "        _p_best = 99999");
                    L.push(I + "        for _p_i in range(_p_n):");
                    L.push(
                        I +
                            "            _p_d = abs(_p_x - _p_centers[_p_i][0]) + abs(_p_y - _p_centers[_p_i][1])"
                    );
                    L.push(I + "            if _p_d < _p_best:");
                    L.push(I + "                _p_best = _p_d");
                    L.push(I + "                _p_sel = _p_i + 1");
                    L.push(I + "        _p_live = []");
                    L.push(I + "        rcu.SetLCDClear(0x0000)");
                    L.push(I + "        if _p_sel == _p_n:");
                    for (let i = 1; i <= N; i++) {
                        L.push(I + "            _p_task" + i + "()");
                    }
                    for (let i = 1; i < N; i++) {
                        L.push(I + "        elif _p_sel == " + i + ":");
                        L.push(I + "            _p_task" + i + "()");
                    }
                    // 任务注册了显示刷新函数 -> 屏幕交给它，只显示它自己的界面，
                    // 不再画任务格、也不再响应触摸（需要换任务请复位重跑）
                    L.push(I + "        if len(_p_live) > 0:");
                    L.push(I + "            while True:");
                    L.push(I + "                for _p_f in _p_live:");
                    L.push(I + "                    _p_f()");
                    L.push(I + "                rcu.SetWaitForTime(0.05)");
                    L.push(I + "        else:");
                    L.push(I + "            _p_draw_panel()");
                    L.push(I + "    rcu.SetWaitForTime(0.05)");

                    Py.functionNames_["任务面板"] =
                        "\ndef task_panel():\n" +
                        taskDefs.join("\n") +
                        "\n" +
                        L.join("\n") +
                        "\n";

                    return `task_panel()\r\n`;
                },
                block_SiteLearnQzXvBnMkLpRt: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("sensor");
                    ScratchBlocks.Python.Import("trace");

                    const Py = ScratchBlocks.Python;

                    // 0 = 自动（读 E007）  4 = 4 光电  7 = 循迹卡
                    const mode = String(block.getFieldValue("SITE_MODE") || "0");
                    let secs = "";
                    try {
                        secs = Py.valueToCode(block, "SITE_SEC", 16);
                    } catch (e) {
                        secs = "";
                    }
                    if (!secs) secs = "8";

                    // 面板里跑：结果停在屏幕上等你看完再返回（否则面板会立刻重绘把它盖掉）
                    const hold = inPanel() ? "1" : "0";

                    // 屏高：M6 是 240，E6/E7 是 320。场地学习原来写死 320 的坐标，
                    // 在 M6 上标题和最后一行会跑到屏幕外面，所以这里跟自动整定一样按设备传。
                    const sh =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6"
                            ? "240"
                            : "320";

                    Py.functionNames_["界面工具"] = UI_CORE;
                    Py.functionNames_["场地学习"] = SITE_CORE;

                    return (
                        "site_learn(" +
                        mode +
                        ", " +
                        secs +
                        ", " +
                        hold +
                        ", " +
                        sh +
                        ")\r\n"
                    );
                },
                block_AutoTunePidQmZxNvRbLhJd: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("sensor");
                    ScratchBlocks.Python.Import("trace");
                    ScratchBlocks.Python.Import("motor");
                    ScratchBlocks.Python.Import("math");

                    const Py = ScratchBlocks.Python;

                    let spd = "";
                    try {
                        spd = Py.valueToCode(block, "TUNE_SPD", 16);
                    } catch (e) {
                        spd = "";
                    }
                    if (!spd) spd = "40";

                    let amp = "";
                    try {
                        amp = Py.valueToCode(block, "TUNE_AMP", 16);
                    } catch (e) {
                        amp = "";
                    }
                    if (!amp) amp = "25";

                    let secs = "";
                    try {
                        secs = Py.valueToCode(block, "TUNE_SEC", 16);
                    } catch (e) {
                        secs = "";
                    }
                    if (!secs) secs = "6";

                    // 0 = 黑线  1 = 白线
                    const white = String(
                        block.getFieldValue("TUNE_COLOR") || "0"
                    );

                    // 屏高：M6 是 240，E6/E7 是 320，用来算结果显示的起始纵坐标
                    const sh =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6"
                            ? "240"
                            : "320";

                    // 面板里跑：结果停在屏幕上等你看完再返回
                    const hold = inPanel() ? "1" : "0";

                    Py.functionNames_["界面工具"] = UI_CORE;
                    Py.functionNames_["自动整定PID"] = TUNE_CORE;

                    return (
                        "autotune_pid(" +
                        spd +
                        ", " +
                        amp +
                        ", " +
                        secs +
                        ", " +
                        white +
                        ", " +
                        sh +
                        ", " +
                        hold +
                        ")\r\n"
                    );
                },
                block_ServoStateQmZxNvRbLhJd: function (block) {
                    ScratchBlocks.Python.Import("servo");

                    // 数字舵机的「上电复位」设定：舵机掉电重启后会自己跑到这里设的角度。
                    // 出厂默认是开启 + 180 度，8 路舵机一起启动时电流冲击把舵机拉重启，
                    // 它就会自己朝 180 度转，撞上机构限位卡死 —— 看起来就是「往反方向转」。
                    const port = block.getFieldValue("SERVO_PORT") || "1";
                    const on = block.getFieldValue("SERVO_STATE") || "0";
                    const spd = block.getFieldValue("SERVO_ST_SPEED") || "100";
                    const ang = block.getFieldValue("SERVO_ST_ANGLE") || "180";

                    return (
                        "servo.SetMagneticServoState(" +
                        port +
                        ", " +
                        on +
                        ", " +
                        spd +
                        ", " +
                        ang +
                        ")\r\n"
                    );
                },
                block_ServoAngleQmZxNvRbLhJdWk: function (block) {
                    ScratchBlocks.Python.Import("servo");
                    ScratchBlocks.Python.Import("rcu");

                    // 舵机类型：0 数字舵机(9520/9528) 1 小型舵机(9524) 2 180 度舵机
                    // 老工程没有这个字段，缺省按数字舵机走，行为不变
                    const kind = block.getFieldValue("SERVO_TYPE") || "0";
                    const port = block.getFieldValue("SERVO_PORT") || "1";
                    const speed = block.getFieldValue("SERVO_SPEED") || "70";
                    // 转向：0 自动(最短) 1 正转(角度变大) 2 反转(角度变小)
                    const dir = block.getFieldValue("SERVO_DIR") || "0";
                    const wait = block.getFieldValue("SERVO_WAIT") || "1";

                    let angle = "";
                    try {
                        angle = ScratchBlocks.Python.valueToCode(
                            block,
                            "SERVO_ANGLE",
                            16
                        );
                    } catch (e) {
                        angle = "";
                    }
                    if (!angle) angle = "90";

                    ScratchBlocks.Python.functionNames_["舵机转到角度"] = SERVO_CORE;

                    return (
                        "servo_angle(" +
                        kind +
                        ", " +
                        port +
                        ", " +
                        angle +
                        ", " +
                        speed +
                        ", " +
                        dir +
                        ", " +
                        wait +
                        ")\r\n"
                    );
                },
            },
        };
    }
    getInfo() {
        return {
            id: "TeStQmZxNvRbLhJdWkCp",
            name: "数据测试",
            color1: "#006eff",
            color2: "#0058cc",
            color3: "#0058cc",
            blockIconURI: this.imgs.blockIcon["TEST"],
            menuIconURI: this.imgs.menuIcon["TEST"],
            supportDevice: ["E6", "E7", "M6"],
            blocks: [
                {
                    opcode: "block_ZBtSNzlYrFppaVxQtmWO",
                    blockType: "command",
                    text: "释放所有 [RELEASE_TYPE]",
                    arguments: {
                        RELEASE_TYPE: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_type",
                            defaultValue: "0",
                        },
                    },
                },
                {
                    opcode: "block_vFKdnEQUZCVetfTBMaFH",
                    blockType: "command",
                    text: "显示舵机角度 [menu_KmTtvwKsxqccPDNHoIPt]",
                    arguments: {
                        menu_KmTtvwKsxqccPDNHoIPt: {
                            type: ArgumentType.STRING,
                            menu: "menu_KmTtvwKsxqccPDNHoIPt",
                            defaultValue: "12345678",
                        },
                    },
                },
                {
                    opcode: "block_TnPvQmWsXrZkLdBfJhGc",
                    blockType: BlockType.CONDITIONAL,
                    // 固定 8 个分支槽：M6 上只用前 6 个。
                    // 不按设备动态改 branchCount，是为了同一份项目在两种控制器
                    // 之间切换时不会丢掉第 7、8 槽里已经写好的积木。
                    branchCount: 8,
                    isTerminal: true,
                    text: (function () {
                        const isM6 =
                            TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6";
                        const n = isM6 ? 6 : 8;
                        const arr = [
                            "任务面板 [PANEL_DEV] [PANEL_DIR] · 任务1",
                        ];
                        for (let i = 2; i <= 8; i++) {
                            if (i === n) {
                                arr.push("任务" + i + " · 全部执行");
                            } else if (i > n) {
                                arr.push("任务" + i + " · 当前控制器不使用");
                            } else {
                                arr.push("任务" + i);
                            }
                        }
                        arr.push(
                            "点击任务格执行；最后一格按顺序执行前面所有任务，带显示积木的任务会独占屏幕"
                        );
                        return arr;
                    })(),
                    arguments: {
                        PANEL_DEV: {
                            type: ArgumentType.STRING,
                            menu: "menu_panel_dev",
                            defaultValue: "0",
                        },
                        PANEL_DIR: {
                            type: ArgumentType.STRING,
                            menu: "menu_panel_dir",
                            defaultValue: "2",
                        },
                    },
                },
                {
                    opcode: "block_MtKpWnQeRbXyZvLhJsDf",
                    blockType: "command",
                    text: "显示马达编码值",
                },
                {
                    opcode: "block_SiteLearnQzXvBnMkLpRt",
                    blockType: "command",
                    text: "场地学习 [SITE_MODE] 扫描 [SITE_SEC] 秒",
                    arguments: {
                        SITE_MODE: {
                            type: ArgumentType.STRING,
                            menu: "menu_site_mode",
                            defaultValue: "0",
                        },
                        SITE_SEC: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "8",
                        },
                    },
                },
                {
                    opcode: "block_AutoTunePidQmZxNvRbLhJd",
                    blockType: "command",
                    text: "自动整定PID [TUNE_COLOR] 速度 [TUNE_SPD] 振幅 [TUNE_AMP] 最长 [TUNE_SEC] 秒",
                    arguments: {
                        TUNE_COLOR: {
                            type: ArgumentType.STRING,
                            menu: "menu_tune_color",
                            defaultValue: "0",
                        },
                        TUNE_SPD: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "40",
                        },
                        TUNE_AMP: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "25",
                        },
                        TUNE_SEC: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "6",
                        },
                    },
                },
                {
                    opcode: "block_ServoStateQmZxNvRbLhJd",
                    blockType: "command",
                    text: "数字舵机 [SERVO_PORT] 上电 [SERVO_STATE] 速度 [SERVO_ST_SPEED] 角度 [SERVO_ST_ANGLE]",
                    arguments: {
                        SERVO_PORT: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_port",
                            defaultValue: "1",
                        },
                        SERVO_STATE: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_state",
                            defaultValue: "0",
                        },
                        SERVO_ST_SPEED: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "100",
                        },
                        SERVO_ST_ANGLE: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "180",
                        },
                    },
                },
                {
                    opcode: "block_ServoAngleQmZxNvRbLhJdWk",
                    blockType: "command",
                    text: "[SERVO_TYPE] [SERVO_PORT] 转到 [SERVO_ANGLE] 度 速度 [SERVO_SPEED] [SERVO_DIR] [SERVO_WAIT]",
                    arguments: {
                        SERVO_TYPE: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_type",
                            defaultValue: "0",
                        },
                        SERVO_PORT: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_port",
                            defaultValue: "1",
                        },
                        SERVO_ANGLE: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "90",
                        },
                        SERVO_SPEED: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_speed",
                            defaultValue: "70",
                        },
                        SERVO_DIR: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_dir",
                            defaultValue: "0",
                        },
                        SERVO_WAIT: {
                            type: ArgumentType.STRING,
                            menu: "menu_servo_wait",
                            defaultValue: "1",
                        },
                    },
                },
            ],
            menus: {
                menu_KmTtvwKsxqccPDNHoIPt: "menu_KmTtvwKsxqccPDNHoIPt",
                menu_panel_dev: "menu_panel_dev",
                menu_panel_dir: "menu_panel_dir",
                menu_site_mode: "menu_site_mode",
                menu_tune_color: "menu_tune_color",
                menu_servo_type: "menu_servo_type",
                menu_servo_port: "menu_servo_port",
                menu_servo_dir: "menu_servo_dir",
                menu_servo_state: "menu_servo_state",
                menu_servo_speed: "menu_servo_speed",
                menu_servo_wait: "menu_servo_wait",
            },
        };
    }

    menu_KmTtvwKsxqccPDNHoIPt() {
        return [
            {
                text: "P1",
                value: "1",
            },
            {
                text: "P2",
                value: "2",
            },
            {
                text: "P3",
                value: "3",
            },
            {
                text: "P4",
                value: "4",
            },
            {
                text: "P5",
                value: "5",
            },
            {
                text: "P6",
                value: "6",
            },
            {
                text: "P7",
                value: "7",
            },
            {
                text: "P8",
                value: "8",
            },
            {
                text: "全部",
                value: "12345678",
            },
        ];
    }

    menu_panel_dev() {
        return [
            {
                text: "自动",
                value: "0",
            },
            {
                text: "M6 · 6格",
                value: "1",
            },
            {
                text: "E6 · 8格",
                value: "2",
            },
        ];
    }

    menu_panel_dir() {
        return [
            {
                text: "任务1在上方",
                value: "2",
            },
            {
                text: "任务1在下方",
                value: "1",
            },
        ];
    }

    menu_site_mode() {
        return [
            {
                text: "自动识别",
                value: "0",
            },
            {
                text: "4 光电",
                value: "4",
            },
            {
                text: "循迹卡",
                value: "7",
            },
        ];
    }

    menu_tune_color() {
        return [
            {
                text: "黑线",
                value: "0",
            },
            {
                text: "白线",
                value: "1",
            },
        ];
    }

    // 三种舵机的驱动函数不同，选错类型舵机不动（数字舵机走 IIC 指令集，
    // 小型舵机 / 180 度舵机走 PWM 通道），所以放在积木最前面显眼的位置
    menu_servo_type() {
        return [
            {
                text: "数字舵机 9520/9528",
                value: "0",
            },
            {
                text: "小型舵机 9524",
                value: "1",
            },
            {
                text: "180°舵机",
                value: "2",
            },
        ];
    }

    menu_servo_port() {
        return [
            {
                text: "P1",
                value: "1",
            },
            {
                text: "P2",
                value: "2",
            },
            {
                text: "P3",
                value: "3",
            },
            {
                text: "P4",
                value: "4",
            },
            {
                text: "P5",
                value: "5",
            },
            {
                text: "P6",
                value: "6",
            },
            {
                text: "P7",
                value: "7",
            },
            {
                text: "P8",
                value: "8",
            },
        ];
    }

    // 数字舵机按最短路径自己选方向，跨 0 度时容易从另一侧绕到限位上。
    // 选「正转 / 反转」就分步往那个方向走，绕不过去
    menu_servo_dir() {
        return [
            {
                text: "自动",
                value: "0",
            },
            {
                text: "正转",
                value: "1",
            },
            {
                text: "反转",
                value: "2",
            },
        ];
    }

    // 舵机掉电重启后要不要自己跑回某个角度。出厂是「开启 + 180 度」，
    // 多路舵机同时启动、电流被拉低时舵机会重启，然后自己朝 180 度转
    menu_servo_state() {
        return [
            {
                text: "不复位",
                value: "0",
            },
            {
                text: "复位到",
                value: "1",
            },
        ];
    }

    // 速度 0~100：数字舵机满速就是 100，官方例程基本都用 100
    menu_servo_speed() {
        return [
            {
                text: "慢",
                value: "40",
            },
            {
                text: "中",
                value: "70",
            },
            {
                text: "快",
                value: "100",
            },
        ];
    }

    menu_servo_wait() {
        return [
            {
                text: "等它转到位",
                value: "1",
            },
            {
                text: "发完就继续",
                value: "0",
            },
        ];
    }

    block_xWknoQCrmKNXfagDMbhD(args) {}
    block_SDOoSPfptMHWVQfTGqXo(args) {}
    block_FjInpFeJYPtLtZVDyiWP(args) {}
    block_ZBtSNzlYrFppaVxQtmWO(args) {}
    block_vFKdnEQUZCVetfTBMaFH(args) {}
    block_MtKpWnQeRbXyZvLhJsDf(args) {}
    block_TnPvQmWsXrZkLdBfJhGc(args) {}
    block_SiteLearnQzXvBnMkLpRt(args) {}
    block_AutoTunePidQmZxNvRbLhJd(args) {}
    block_ServoAngleQmZxNvRbLhJdWk(args) {}
    block_ServoStateQmZxNvRbLhJd(args) {}
    block_krwEtftxigXHZOKzoyHA(args) {}
}
(function () {
    return {
        TeStQmZxNvRbLhJdWkCp: TeStQmZxNvRbLhJdWkCpBlock,
    };
})();
