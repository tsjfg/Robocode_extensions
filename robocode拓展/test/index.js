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
         * 此时显示类积木（显示角度 / 显示马达编码值）会改成生成
         * 「每帧刷新」形式的函数并注册给面板，而不是自己开一个 while True，
         * 否则任务永远不会返回，面板的触摸轮询会被卡死，而且两边画面互相覆盖。
         */
        let panelDepth = 0;
        const inPanel = () => panelDepth > 0;

        /**
         * UI_CORE 里的 _UI_SW 是按 E6（240 宽）写的，M6 是 320 宽。
         * 不替换的话，标题分隔线 / 内容分隔线 / 进度条在 M6 上都短 80px ——
         * 一条线铺不满屏幕，看起来像画歪了。
         *
         * 参数传屏高（240 / 320，字符串或数字都行），屏宽由它推：
         *   M6 横屏 320x240 -> 屏宽 320
         *   E6 竖屏 240x320 -> 屏宽 240
         */
        const screenW = (sh) => (String(sh) === "240" ? 320 : 240);
        const uiCore = (sw) =>
            UI_CORE.replace(/_UI_SW(\s*)=\s*240/, "_UI_SW$1= " + sw);

        /**
         * 场地学习底层 —— 一屏两个按钮，按控制器 E007 自动切换。
         *
         *    E007 = 7  循迹卡 BE-1149
         *        按钮① 扫描 CH3 4 5      中间三路，巡线误差来源
         *        按钮② 扫描 CH1 2 6 7    外侧四路，只做路口判断
         *    E007 = 其它（4 光电 P1~P4）
         *        按钮① 扫描 P2 P3        巡线误差来源，两路必须同款
         *        按钮② 扫描 P1 P4        外侧两路，只做路口判断
         *
         * 点按钮只扫这一组，另一组数据原样保留；结果页点屏幕回菜单，左键退出。
         * 一次扫全部会被最弱的那一路把结果拉下来，混用两款光电时怎么学都失败，
         * 所以这里强制分组 —— 两组各自判断行不行，互不覆盖。
         *
         * 采样（4 光电与循迹卡共用 _site_calc）：
         *   反复读 0~4095 的模拟值（越白越大），每一路保留完整样本，扫完统一算：
         *     lo / hi = 样本的 P10 / P90 —— 截掉两端各 10% 的异常值，比 min/max 抗噪
         *     阈值     = 1D k-means(k=2) 迭代到「黑样本均值」和「白样本均值」的中点
         *     黑白两侧占比都要 >= 15%，否则判这一路「没扫到线」
         *
         * 写到哪里（断电不丢，重跑程序不用再学）：
         *   4 光电：阈值 -> sensor.SetLightSensorThreshold(p, 阈值)
         *           黑白差 -> E011~E014（P1~P4 各一个地址）
         *           读的一方用「中点 ± 黑白差/2」还原压线值和底色值
         *   循迹卡：阈值 -> trace.SetTraceV2Threshold(端口, 通道, 阈值)（0~255）
         *
         * 只动 E011~E014（用户自由存放区），E025 之后是加密学习值，绝不能写。
         * ★ E004 已让给「轮胎类型」（1 小轮胎 / 2 大轮胎），黑白差从 E001 搬到 E011。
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

_UI_SW      = 240      # 屏宽（生成时按设备替换：M6 是 320，E6/E7 是 240）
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
    #   ★ 用 " " * k 一次补齐：while 里逐个 s + " " 每轮都新建一个字符串
    s = str(s)
    if len(s) < n:
        s = s + " " * (n - len(s))
    return s


def _ui_rpad(s, n):
    # 左侧补空格到 n 个字符（数值右对齐，位数变化时不会左右跳）
    s = str(s)
    if len(s) < n:
        s = " " * (n - len(s)) + s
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


def _ui_s1(v):
    # 带符号的 1 位小数，右对齐到 7 个字符：+12.3 / -12.3
    #   补空格是为了「+9.9」和「-123.4」位数不同时数字不会左右跳
    if v >= 0.0:
        return _ui_rpad("+" + _ui_f1(v), 7)
    return _ui_rpad(_ui_f1(v), 7)


def _ui_svo(p):
    # 数字舵机角度文字：右对齐 4 位 + "°"
    #   ★ 必须 try：选中的端口没接舵机时 GetMagneticServoDegree 会抛异常，
    #     不接住整个界面函数会直接退出（表现就是「闪一下就没了」）
    try:
        return _ui_i(float(servo.GetMagneticServoDegree(int(p))), 4) + "°"
    except:
        return "  --"


def _ui_svo_rel(p):
    # 释放数字舵机扭矩（界面上可以用手掰着看角度）
    #   端口没接舵机、或者是小型 / 180 度舵机，都不该让界面挂掉
    try:
        servo.SetMagneticServoMotor(int(p), 0)
    except:
        pass


# ------- 车体转角（按编码值算，和 PID巡线 的「转角度」积木同一套几何） -------
#   角度 = 两轮走过的弧长差 / 轮距，而弧长 = 编码值 / 每圈编码 × 轮周长
#   化简后：角度(度) = (左轮 - 右轮) × 轮径 × 180 / (每圈编码 × 轮距)
#   正数 = 右转（顺时针），和「转角度」积木同号
#   ★ 这里的几何必须和 PID巡线 的 wheel_d() / PID_WHEEL_B / enc_cpr() 完全一致：
#     显示角度 只是把「转角度」积木的编码 -> 角度反过来算，任何一处不一致
#     都会出现「车实际转了 90°、屏幕显示别的数」。
#       · 轮径：E017 在 30~200（3.0~20.0cm）直接用；否则按 E004 查表
#       · 轮距：读 E008（毫米 mm，60~400mm 合法），没填/脏数据回退 12.0；
#         和 PID巡线 的 wheel_b() 完全同口径（E016 是旧地址，不再读）
#       · 每圈编码：按 E005 查表
_UI_WHEEL_D_TAB = [6.5, 7.0]   # 只作兜底：E017 没填 / 脏数据时按 E004 查表（下标 0 小 / 1 大）
_UI_WHEEL_D = 6.5      # 轮径 cm，E017 和 E004 都没填时用这个
_UI_WHEEL_B = 12.0     # 默认轮距 cm（E008 没填 / 脏数据时兜底，和 PID巡线 一致）
_UI_WHEEL_B_ADDR = 8   # E008：轮距（mm，整数）—— 和 PID巡线 共用
_UI_WHEEL_B_MIN = 60   # E008 合法范围：6.0 ~ 40.0cm（和 PID巡线 一致）
_UI_WHEEL_B_MAX = 400
_UI_WHEEL_D_MIN = 30   # E017 合法范围：3.0 ~ 20.0cm（和 PID巡线 一致）
_UI_WHEEL_D_MAX = 200
_UI_CPR_TAB = [360, 2048, 360]   # 每圈编码值：白红 BE-3582 / 灰红 BE-9523 / 小型 BE-3579


def _ui_geo():
    # 轮径：和 PID巡线 wheel_d() 同一套：
    #   E017 在 30~200（3.0~20.0cm）-> 直接用（「初始化」会把生效值回写进来）
    #   E017 没填 / 脏数据 -> 按 E004 轮胎类型查表（2 大轮胎 7.0 / 其它 6.5）
    # 轮距：读 E008（毫米 mm，合法 60~400mm 即 6.0~40.0cm），没填/脏数据回退
    # _UI_WHEEL_B = 12.0，和 PID巡线 的 wheel_b() 完全一致（E016 旧地址不再读）。
    d = _UI_WHEEL_D
    v = rcu.GetData(17)         # E017：轮径 × 10
    if _UI_WHEEL_D_MIN <= v <= _UI_WHEEL_D_MAX:
        d = v / 10.0
    else:
        t = rcu.GetData(4)      # E004：轮胎类型（E017 没填时的兜底）
        if t == 2:
            d = _UI_WHEEL_D_TAB[1]
        elif t == 1:
            d = _UI_WHEEL_D_TAB[0]
    if d <= 0.1:
        d = _UI_WHEEL_D
    b = _UI_WHEEL_B
    vb = rcu.GetData(8)         # E008：轮距（mm，整数），除以 10 换成 cm
    if _UI_WHEEL_B_MIN <= vb <= _UI_WHEEL_B_MAX:
        b = vb / 10.0
    return d, b


def _ui_body_deg():
    # 车体累计转角（度）：从上电 / 左键清零之后算起
    d, b = _ui_geo()
    mi = 0
    m = rcu.GetData(5)          # E005：1 白红 / 2 灰红 / 3 小型
    if m == 2:
        mi = 1
    elif m == 3:
        mi = 2
    cpr = _UI_CPR_TAB[mi]
    return (motor.GetMotorCode(1) - motor.GetMotorCode(2)) * d * 180.0 / (cpr * b)


def _ui_head(title):
    # 标题栏：清屏 -> 标题 -> 分隔线
    #   ★ 每一笔单独 try：屏幕接口在个别字符串 / 坐标上出错时只少画这一笔，
    #     不能让整个界面函数直接退出 —— 退出后屏幕停在半成品画面，也点不动
    try:
        rcu.SetLCDClear(0x0000)
    except:
        pass
    try:
        rcu.SetDisplayStringXY(8, 6, title, _UI_C_TITLE, 0x0000, 0)
    except:
        pass
    try:
        rcu.SetLCDRectangle2(0, _UI_TITLE_H, _UI_SW - 2, 1, 1, _UI_LINE)
    except:
        pass


def _ui_rule(y):
    # 内容区里的分组分隔线
    try:
        rcu.SetLCDRectangle2(0, y, _UI_SW - 2, 1, 1, _UI_LINE)
    except:
        pass


def _ui_foot(tip, sh):
    # 底栏：分隔线 + 操作提示。tip 为空就只画线
    y = sh - 30
    _ui_rule(y)
    if tip != "":
        try:
            rcu.SetDisplayStringXY(8, y + 8, tip, _UI_C_DIM, 0x0000, 0)
        except:
            pass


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


def _ui_w(s):
    # 字符串在屏上占多少像素：ASCII 8px，中文 16px（和字库一致）
    #   用来做居中 / 判断一行放不放得下，别再靠肉眼数格子
    w = 0
    try:
        for ch in str(s):
            if ord(ch) > 127:
                w = w + 16
            else:
                w = w + 8
    except:
        pass
    return w


def _ui_btn(x, y, w, h, c):
    # 按钮：实心暗底 + 2px 亮边
    #   ★ 以前用 SetLCDRectangle2(..., linewidth=0) 描两遍 1px 边：
    #     深色按钮（0x2104 / 0x18C3）在屏上几乎看不见，像根本没有按钮。
    #     现在先填一层实心暗底，再按官方示例用 linewidth=2 描亮边。
    #   ★ 每笔 try：填色接口不支持时也要把边框画出来
    try:
        rcu.SetLCDFilledRectangle2(x, y, w, h, 0x2104)
    except:
        pass
    try:
        rcu.SetLCDRectangle2(x, y, w, h, 2, c)
    except:
        pass


def _ui_ctext(x, y, w, s, c):
    # 在 [x, x+w) 这一段里水平居中写一行；返回 1 = 写上去了，0 = 写失败
    #   ★ 不让异常往外冒：调用方可以按返回值换短字符串 / 英文兜底，
    #     界面其余部分照常画、循环照常跑
    try:
        xx = x + (w - _ui_w(s)) // 2
        if xx < x:
            xx = x
        rcu.SetDisplayStringXY(xx, y, s, c, 0x0000, 0)
        return 1
    except:
        return 0


def _ui_touch():
    # 读一次点击并等手指抬起：返回 (x, y)；没点到 / 读不到返回 (0, 0)
    #   ★ 先判一次 GetTouchScreen()，之后连着读 X/Y，重试过程中不要再调 GetTouchScreen()：
    #     固件 ReadTouchState() 每次都会把触摸滤波状态机清 0，夹在 X/Y 之间反复清
    #     会导致坐标一直读回 0（点了没反应）。任务面板能点的写法就是连着读 X/Y。
    #   ★ X/Y 未触摸返回 0，贴边会夹到 1，所以 > 2 才算真点到；
    #     就算 GetTouchScreen() 不灵，只要 X/Y 读到有效坐标也算点到。
    #   ★ 必须等抬手（连续两次读到无效坐标）再返回，否则一次长按会被判成好几次点击。
    #   ★ 全程包 try：触摸接口任何一步不支持 / 抛异常都当「没点到」，
    #     不能让调用它的界面循环直接崩掉（否则屏幕只剩静态框线、也点不动）。
    try:
        pressed = rcu.GetTouchScreen()
        x = rcu.GetTouchScreenX()
        y = rcu.GetTouchScreenY()
        if x > 2 and y > 2:
            pressed = 1
        if not pressed:
            return 0, 0
        n = 1
        while n < 12 and (x <= 2 or y <= 2):
            rcu.SetWaitForTime(0.02)
            x = rcu.GetTouchScreenX()
            y = rcu.GetTouchScreenY()
            n = n + 1
        if x <= 2 or y <= 2:
            return 0, 0
        m = 0
        low = 0
        while m < 20:
            rcu.SetWaitForTime(0.05)
            rx = rcu.GetTouchScreenX()
            ry = rcu.GetTouchScreenY()
            if rx <= 2 or ry <= 2:
                low = low + 1
                if low >= 2:
                    break
            else:
                low = 0
            m = m + 1
        return x, y
    except:
        return 0, 0
`;

        const DRIVE_CORE = `
# ============================================================
#  巡线驱动（测量用）—— 由「显示马达编码值」的巡线速度生成
#
#  目的只有一个：让车沿赛道跑起来，好读编码值。
#  所以这里只保留「沿线走」必需的部分，不做路口判断、距离控制、
#  停车摆正、死区补偿、电压补偿 —— 那些是正式巡线程序的事。
#
#  ★ 增益不写死：程序里拖了「PID巡线」扩展的「设置PID Kp Ki Kd」积木，
#    这里就用你填的那组（连 PID_MAX_OUT 限幅一起拿过来）；
#    没拖就用它按 E005 + E007 查的默认表。见 _drv_take_pid()。
#    所以两边跑出来的走线基本一样，测到的编码值可以直接用。
#
#  ★ 误差口径也和「PID巡线」完全一致（4 光电同样读 E011~E014 +
#    控制器逐路阈值，循迹卡同样用 7 路重心法），不用再乘系数。
#
#  ★ 脱线处理也一致：连续 3 拍判到两路离线 -> 满舵朝最后一次误差方向
#    找线（不是停车）。屏幕上的「M1-M2 差值」标签同时变红提醒你这一拍
#    的数字不是沿线跑出来的。
# ============================================================

_DRV_PORT     = 1        # 循迹卡插在哪个端口
_DRV_KP       = 0.8      # 兜底值：程序里没装「PID巡线」扩展时才用
_DRV_KI       = 0.0
_DRV_KD       = 1.6
_DRV_OUT_MAX  = 100.0    # 修正量上限（装了 PID巡线 就换成它的 PID_MAX_OUT）
_DRV_INT      = 0.0      # 积分累计
_DRV_I_LIM    = 1000.0   # 积分限幅（和 PID巡线 一致）
_DRV_PID_OK   = 0        # 1 = 增益是从 PID巡线 那边拿的
_DRV_OUT_OK   = 0        # 1 = 能用 PID巡线 的 slow_speed / dead_zone / speed_control
_DRV_ON       = 50       # 循迹卡黑度门槛（和 PID巡线 一致）
_DRV_CONTRAST = 300      # 循迹卡极差门槛（同上）
_DRV_WHITE    = 0        # 内部标志：1 = 白线，0 = 黑线（由 _drv_cfg 按下拉的 0=白/1=黑 换算）
_DRV_MODE     = 0        # 0 未定 / 4 4 光电 / 7 循迹卡
_DRV_CZ_V     = [-1.0, -1.0, -1.0, -1.0]   # 每路「压线光值」
_DRV_CZ_S     = [1.0, 1.0, 1.0, 1.0]       # 每路黑白差（带符号）
_DRV_LAST     = 0.0      # 上一拍误差（脱线时用它决定往哪边找线）
_DRV_FIRST    = 1        # 首拍不叠加 D，否则误差从 0 跳变会把车拽一下
_DRV_LOST     = 0        # 本拍是否脱线
_DRV_GAP      = 0        # 本拍按「虚线缺口」直行等线（和 PID巡线 gap_mode 同义）
_DRV_LOST_TH  = 0.6      # 归一化脱线门槛（同 PID巡线 的 PID_CZ_LOST）
_DRV_LOST_N   = 3        # 连续这么多拍才算真脱线（单拍光值抖动不算）
_DRV_LOST_CNT = 0        # 连续脱线计数
_DRV_WAS_LOST = 0        # 上一拍是否脱线（刚找回线时跳过 D，否则会被拽一下）
_DRV_SIGN     = 0        # 最后一次「够大」的误差方向（脱线时往哪边找线）
_DRV_SIGN_TH  = 3        # 误差超过这个值才记录方向（同 PID巡线 的 PID_SIGN_TH，抗噪）
_DRV_RAW      = [0, 0, 0, 0, 0, 0, 0, 0]   # 循迹卡 7 路缓存（复用，别每拍新建 list）


def _drv_take_pid():
    # 复用「PID巡线」扩展的增益。
    #   程序里在前面拖了「设置PID Kp Ki Kd」积木 -> 用的就是你填的那组；
    #   没拖                                 -> 按 E005 + E007 查它的默认表；
    #   整个程序都没装 PID巡线 扩展            -> 退回上面的兜底值。
    #
    # 为什么要调 apply_param() 而不是直接读 PID_KP：
    #   PID_KP 模块初始化时是 PID_KP_TAB[0]（0.015），那是「4 光电未归一化」
    #   的老量纲；只有 apply_param() 才会把 override 或默认表装到它上面。
    #   直接读会拿到一个量纲完全不对的数，修正量只有 1.5，车根本不动。
    #
    # apply_param() 里还有 mode_refresh / enc_rate_init，都是幂等初始化，
    # 调一次不会有副作用；参数中途不会变，所以只在开始巡线时调一次。
    global _DRV_KP, _DRV_KI, _DRV_KD, _DRV_OUT_MAX, _DRV_PID_OK, _DRV_OUT_OK
    try:
        apply_param()
        _DRV_KP = PID_KP
        _DRV_KI = PID_KI
        _DRV_KD = PID_KD
        _DRV_PID_OK = 1
    except:
        # 没装 PID巡线 / 版本太老没有 apply_param：保持兜底值，照常能跑
        _DRV_PID_OK = 0
        _DRV_OUT_OK = 0
        return 0
    # 限幅单独取：万一老版本没有 PID_MAX_OUT，不该把已经拿到的 Kp/Ki/Kd 一起丢掉
    try:
        _DRV_OUT_MAX = PID_MAX_OUT
    except:
        pass
    # 输出路径要用 PID巡线 的 slow_speed / dead_zone（和真巡线发一样的指令）。
    # 老版本可能没有这两个函数 —— 先探一下（两个都是纯计算，不动电机），
    # 缺了就退回自带的 clamp，不至于直接抛 NameError 把程序打断。
    try:
        _drv_probe = slow_speed(50.0, 0.0, 0.0)
        _drv_probe = dead_zone(50.0)
        _DRV_OUT_OK = 1
    except:
        _DRV_OUT_OK = 0
    return 1


def _drv_trace_state():
    # 读 7 路模拟值判断循迹卡在不在：
    #   1 = 卡在读（有数据）
    #   2 = 没插卡（I2C 无应答，读回 0xFF = 255）
    #   0 = 未知（全 0 / 超量程 / 读失败）
    #   ★ 8 位量程（0~255）时白底全 255 不等于没插卡，用命令 9 的状态位图区分
    try:
        s = 0
        all255 = 1
        for i in range(1, 8):
            # ★ 模拟值寄存器 = 20+通道（官方块 GetTraceV2I2C 就是 20+通道）
            v = trace.GetTraceV2I2C(_DRV_PORT, 20 + i)
            if v < 0 or v > 4095:
                return 0
            if v != 255:
                all255 = 0
            s = s + v
        if s == 0:
            return 0
        if all255 == 1:
            try:
                b = trace.GetTraceV2I2C(_DRV_PORT, 9)
                if b >= 0 and b <= 127:
                    return 1
            except:
                pass
            return 2
        return 1
    except:
        return 0


def _drv_detect():
    # 阵列类型：E007 = 7 循迹卡 / 4 = 4 光电
    # E007 没记录（0）时用实测数据兜底
    global _DRV_MODE
    if _DRV_MODE != 0:
        return _DRV_MODE
    e7 = rcu.GetData(7)
    if e7 == 7:
        # E007 写了循迹卡：只有 I2C 明确全读回 0xFF（没插卡）才改按 4 光电。
        #   全 0 / 暂时读失败不动摇 E007 —— 否则卡刚上电还没出数就会被错判成 4 光电
        if _drv_trace_state() == 2:
            _DRV_MODE = 4
        else:
            _DRV_MODE = 7
        return _DRV_MODE
    if e7 == 4:
        # E007 明确写了 4 光电：照它走（用户自己选的，不拿 I2C 读数去推翻）
        _DRV_MODE = 4
        return _DRV_MODE
    if _drv_trace_state() == 1:
        _DRV_MODE = 7
    else:
        _DRV_MODE = 4
    return _DRV_MODE


def _drv_prep():
    # 4 光电：从 E011~E014（场地学习写的黑白差）+ 控制器逐路阈值还原「压线光值」
    #   黑线：压线光值 = 阈值 - 黑白差/2      白线：阈值 + 黑白差/2
    #   和 PID巡线 / 自动整定 用的是同一份数据，所以量纲天然一致
    # 循迹卡用不到这些，直接返回：省 4 次 E 区读 + 4 次阈值读
    if _drv_detect() == 7:
        return
    # ★ 先把探头灯打开：固件 GetLightSensor 只在 Flag_ADS==0 时初始化一次，
    #   如果之前有程序把灯关了（SetLightSensorLed(p,0)），再读就是环境光常量，
    #   数值永远不变。这里显式开一次，保证读到的是线反射光。
    for i in range(1, 5):
        try:
            sensor.SetLightSensorLed(i, 1)
        except:
            pass
    for i in range(1, 5):
        span = rcu.GetData(10 + i)              # E011~E014
        mid = 0
        try:
            mid = sensor.GetLightSensorThreshold(i)
        except:
            mid = 0
        if span <= 100 or span > 4000 or mid <= 0 or mid > 4095:
            _DRV_CZ_V[i - 1] = -1.0             # 这一路没有可用数据
            continue
        half = span // 2
        if _DRV_WHITE == 1:
            _DRV_CZ_V[i - 1] = mid + half
            _DRV_CZ_S[i - 1] = -float(span)
        else:
            _DRV_CZ_V[i - 1] = mid - half
            _DRV_CZ_S[i - 1] = float(span)


def _drv_on(i):
    # 这一路是否压线（二值）：优先用控制器里的逐路阈值
    #   阈值没写过才退回官方数字量（它也是按逐路阈值判的）
    mid = 0
    try:
        mid = sensor.GetLightSensorThreshold(i)
    except:
        mid = 0
    if mid <= 0 or mid > 4095:
        try:
            d = sensor.GetLightSensorData(i)
        except:
            return False
        if _DRV_WHITE == 1:
            return d == 1
        return d == 0
    try:
        v = sensor.GetLightSensor(i)
    except:
        return False
    if _DRV_WHITE == 1:
        return v >= mid
    return v < mid


def _drv_norm(i):
    # 归一化：压线 ≈ 0，离线上 ≈ 1（黑白线通用）
    if _DRV_CZ_V[i - 1] < 0.0:
        return None
    try:
        raw = sensor.GetLightSensor(i)
    except:
        return None
    n = (raw - _DRV_CZ_V[i - 1]) / _DRV_CZ_S[i - 1]
    # 限幅：混用不同款光电时真实黑白差可能远大于示教值，
    # 归一化冲到 10 以上会让误差恒定巨大 -> 满舵 -> 车一直转圈
    if n < -0.5:
        return -0.5
    if n > 2.0:
        return 2.0
    return n


def _drv_lost_dir():
    # 脱线：沿上一次的方向满舵找线，别让车直冲出赛道。
    # ★ 这里不能用 _DRV_LAST：车一离线上，P2/P3 同时读到底色，误差立刻变成 0，
    #   等 3 拍确认脱线时 _DRV_LAST 早就是 0 了，方向就丢了（车会直着跑出去）。
    #   所以单独记一个「最后一次够大的误差方向」_DRV_SIGN，脱线期间不被清零。
    if _DRV_SIGN > 0:
        return 1.0
    if _DRV_SIGN < 0:
        return -1.0
    return 0.0


def _drv_near_bg(i):
    # 这一路的实际光值是否真的贴在「底色端」（离底色不到黑白差的 15%）
    #   黑线：底色是高值；白线：底色是低值。
    #   统一成 (v - 底色) / (底色 - 压线) > -0.15，两种线都适用。
    #   底色 = 压线光值 + 带符号黑白差
    if _DRV_CZ_V[i - 1] < 0.0:
        return True                  # 没有示教数据就不拦
    span = _DRV_CZ_S[i - 1]
    if -50.0 < span < 50.0:
        return True
    bg_v = _DRV_CZ_V[i - 1] + span
    try:
        raw = sensor.GetLightSensor(i)
    except:
        return True
    return (raw - bg_v) / span > -0.15


def _drv_lost_cz():
    # 4 光电脱线判据（和 PID巡线 的 cz_lost 同口径）
    #   示教数据可用 -> 归一化：P2/P3 都贴到底色端才算脱线
    #   没示教       -> 二值：两路同时判不压线
    n2 = _drv_norm(2)
    n3 = _drv_norm(3)
    if n2 is not None and n3 is not None:
        if n2 <= _DRV_LOST_TH or n3 <= _DRV_LOST_TH:
            return 0
        # 归一化说两路都离线，还要实际光值确实贴在底色端才认：
        #   混用不同款光电时弱的那一路归一化范围会被压窄，
        #   只看归一化会时不时误判 -> 车满舵朝一边转圈。
        #   宁可漏判（直着跑出去）也不要误判。
        if _drv_near_bg(2) and _drv_near_bg(3):
            return 1
        return 0
    if not _drv_on(2) and not _drv_on(3):
        return 1
    return 0


def _drv_lost_confirm():
    # 连续 _DRV_LOST_N 拍才算真脱线：
    #   单拍光值抖动（反光、线边缘）不该让车立刻满舵甩出去
    global _DRV_LOST_CNT
    if _drv_lost_cz() == 1:
        if _DRV_LOST_CNT < 60000:
            _DRV_LOST_CNT = _DRV_LOST_CNT + 1
    else:
        _DRV_LOST_CNT = 0
    if _DRV_LOST_CNT >= _DRV_LOST_N:
        return 1
    return 0


def _drv_err_cz():
    # 4 光电：误差为正 = 线在车左侧（P2 在左边）
    global _DRV_LOST
    if _drv_lost_confirm() == 1:
        _DRV_LOST = 1
        return _drv_lost_dir() * 100.0
    _DRV_LOST = 0
    n2 = _drv_norm(2)
    n3 = _drv_norm(3)
    if n2 is not None and n3 is not None:
        return (n3 - n2) * 100.0
    # 没有示教数据：退回二值差 ×100（每路用自己阈值，方向永远是对的）
    p2 = _drv_on(2)
    p3 = _drv_on(3)
    if p2 and not p3:
        return 100.0
    if p3 and not p2:
        return -100.0
    return 0.0


def _drv_gap_try(sv, edge_on):
    # 读不到线时问一下 PID巡线 的虚线缺口容错（gap_wait）：
    #   缺口内（不超过 PID_GAP_MM）-> 返回 True：直行等线，不按脱线满舵。
    #   条件、阈值和 PID巡线 xunxian_once 里那段完全一致：
    #     - 黑度总和 < PID_MIN_SUM(30) 才考虑；
    #     - 或者 < PID_GAP_SEE(150) 且已经在缺口里；
    #     - 丢线前误差已经很大（> PID_GAP_TURN_ERR）或最外侧还压着线 -> 是弯道/横线，不是缺口。
    #   没装 PID巡线 / 老版本没有 gap_wait -> 一律 False（按脱线处理）。
    if _DRV_PID_OK != 1:
        return False
    try:
        if sv < 30.0 or (sv < PID_GAP_SEE and (_gap_on[0] == 1 or _dash_until_d[0] > 0.0)):
            if _gap_on[0] == 0 and _dash_until_d[0] <= 0.0 and (
                    edge_on or math.fabs(_DRV_LAST) > PID_GAP_TURN_ERR):
                _gap_bad[0] = 1
                return False
            return gap_wait()
    except:
        pass
    return False


def _drv_err_trace():
    # 循迹卡：7 路重心法，权重 -3 ~ +3（通道 1 在左）
    #   ★ 这里返回的是「原始」符号（线在左 -> 负），外层 _drv_err() 会取反。
    #     PID巡线 里符号是在输出端抵消的（左轮 = speed + out），
    #     这里统一在误差端处理，两边等价但读起来不容易搞错。
    global _DRV_LOST, _DRV_GAP
    lo = 4095
    hi = 0
    raw = _DRV_RAW
    for i in range(1, 8):
        v = trace.GetTraceV2I2C(_DRV_PORT, 20 + i)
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
    if span < _DRV_CONTRAST:
        # ★ 模拟值极差不够（全黑的路口横线 / 全白 / 线很淡）：
        #   不能直接判脱线 —— 真 PID巡线 这时候是「退回二值」：
        #   每路用控制器里的阈值（场地学习写的）判压不压线，再算重心。
        #   路口横线上 7 路全压 -> 二值重心正好在中间 -> 直着开过去；
        #   这里要是判脱线，车到路口就满舵乱拐，和真巡线完全不一样。
        if _DRV_PID_OK == 1:
            try:
                refresh_level()          # 按整排多数派定「压线电平」
                sv2 = 0.0
                sw2 = 0.0
                edge_on = False
                for i in range(1, 8):
                    if on_line(i):
                        sv2 = sv2 + 100.0
                        sw2 = sw2 + 100.0 * (i - 4)
                        if i == 1 or i == 7:
                            edge_on = True
                if _drv_gap_try(sv2, edge_on):
                    _DRV_LOST = 0
                    _DRV_GAP = 1
                    return 0.0
                if sv2 >= 30.0:
                    _DRV_LOST = 0
                    return sw2 / sv2 * 33.0
            except:
                pass
        _DRV_LOST = 1
        return -_drv_lost_dir() * 100.0
    sv = 0.0
    sw = 0.0
    edge_on = False
    for i in range(1, 8):
        if _DRV_WHITE == 1:
            n = (raw[i] - lo) * 100.0 / span
        else:
            n = (hi - raw[i]) * 100.0 / span
        if n < 1.0:
            n = 1.0
        elif n > 100.0:
            n = 100.0
        if n < _DRV_ON:
            n = 0.0
        elif i == 1 or i == 7:
            edge_on = True
        sv = sv + n
        sw = sw + n * (i - 4)
    if _drv_gap_try(sv, edge_on):
        _DRV_LOST = 0
        _DRV_GAP = 1
        return 0.0
    if sv < 30.0:
        _DRV_LOST = 1
        return -_drv_lost_dir() * 100.0
    _DRV_LOST = 0
    return sw / sv * 33.0


def _drv_err():
    # 统一成「误差为正 = 线在车左侧」，这样输出端只有一种写法
    if _drv_detect() == 7:
        return -_drv_err_trace()
    return _drv_err_cz()


def _drv_clamp(v):
    if v > 100.0:
        return 100
    if v < -100.0:
        return -100
    return int(v)


def _drv_cfg(line):
    # 设定线色 + 取增益 + 重算「压线光值」。
    #   line 直接用下拉的值：0 = 白线，1 = 黑线（全平台统一这个约定）。
    #   内部标志 _DRV_WHITE 仍然按「1 = 白线」写，这里换算一次，
    #   下面所有判断都不用动 —— 改约定只改这一处，不会再漏掉某个分支。
    # ★ 线色必须在函数里改，不能在外面写 _DRV_WHITE = 1 ——
    #   Python 里函数内赋值只会造一个局部变量，全局的还是 0，
    #   白线赛道上归一化方向就反了（车朝线的反方向拐）。
    global _DRV_WHITE
    if line == 1:
        _DRV_WHITE = 0          # 黑线
    else:
        _DRV_WHITE = 1          # 白线
    _drv_take_pid()
    _drv_prep()


def _drv_reset():
    # 开始巡线前清一次：上一段的积分、D 项、脱线计数都不能带进来
    global _DRV_LAST, _DRV_FIRST, _DRV_LOST, _DRV_INT
    global _DRV_LOST_CNT, _DRV_WAS_LOST, _DRV_SIGN, _DRV_GAP
    _DRV_LAST = 0.0
    _DRV_FIRST = 1
    _DRV_LOST = 0
    _DRV_GAP = 0
    _DRV_INT = 0.0
    _DRV_LOST_CNT = 0
    _DRV_WAS_LOST = 0
    _DRV_SIGN = 0
    _drv_take_pid()      # 每段开始时重取一次，中途改了「设置PID」也能跟上
    if _DRV_OUT_OK == 1:
        # 电压补偿基准：和真巡线一样每个动作开头读一次电池电压，
        # 否则 PID_VOLT_K 还是上一次的值（或初始 1.0），掉压时两边速度对不上
        try:
            volt_update()
        except:
            pass
    _drv_prep()


def _drv_step(spd):
    # 巡线一拍：算误差 -> PID -> 左右差速
    #   结构和 PID巡线 的 xunxian_once 一致：同号才累加积分、反号清零、
    #   首拍和脱线时跳过 D 项、脱线时满舵朝最后一次误差方向找线。
    #   这样同一组 Kp/Ki/Kd 在两边的表现才一样，测到的编码值才有参考价值。
    global _DRV_LAST, _DRV_FIRST, _DRV_INT, _DRV_WAS_LOST, _DRV_SIGN, _DRV_GAP
    e = _drv_err()
    lost = _DRV_LOST
    gap = _DRV_GAP
    _DRV_GAP = 0
    d = 0.0
    de = 0.0

    if lost == 1:
        # ---- 脱线：满舵朝最后一次误差方向找线，别让车直冲出赛道 ----
        #   积分冻结，否则脱线期间会一直往同一个方向累加，找回线时车猛甩
        out = _drv_lost_dir() * _DRV_OUT_MAX
    else:
        if e * _DRV_LAST > 0.0:
            _DRV_INT = _DRV_INT + e
            if _DRV_INT > _DRV_I_LIM:
                _DRV_INT = _DRV_I_LIM
            elif _DRV_INT < -_DRV_I_LIM:
                _DRV_INT = -_DRV_I_LIM
        else:
            _DRV_INT = 0.0

        # 刚找回线的这一拍也跳过 D：误差从 ±100 跳回正常值，
        # 这个跳变不是真实的偏差变化率，叠进去车会抖一下
        if _DRV_FIRST == 1 or _DRV_WAS_LOST == 1 or gap == 1:
            d = 0.0
            de = 0.0
        else:
            de = e - _DRV_LAST
            d = _DRV_KD * de

        out = _DRV_KP * e + _DRV_KI * _DRV_INT + d
        if out > _DRV_OUT_MAX:
            out = _DRV_OUT_MAX
        elif out < -_DRV_OUT_MAX:
            out = -_DRV_OUT_MAX
        # 记下方向，供下一拍万一脱线时找线用
        if e > _DRV_SIGN_TH:
            _DRV_SIGN = 1
        elif e < -_DRV_SIGN_TH:
            _DRV_SIGN = -1
    # ---- 输出 ----
    # ★ 装了 PID巡线 就走它那套「大偏差降速 + speed_control（电压补偿 + 死区）」，
    #   这样「显示马达编码值」的巡线 和 真 PID巡线 发出去的指令逐位一致。
    #   以前这里只做 clamp：掉压到 6.5V 时真巡线会自动放大 1.23 倍，
    #   这里不放大 -> 同一个速度填进两边，车跑得不一样快（实测 23/76 对 28/93）；
    #   大弯里真巡线会降速（误差 84 时 -27/92），这里不降（-10/100）。
    #   测出来的编码值要能直接填给「巡线距离」，两边就必须是同一套输出。
    sp = spd
    if _DRV_OUT_OK == 1:
        # 降速只对 ±100 量纲的连续误差做：4 光电用二值兜底时误差只有
        # -100 / 0 / +100 三档，降速会让车在全速和最低速之间来回跳
        # （和 PID巡线 的 chai_zhi_xun_xian_once 判据一致）
        if _drv_detect() == 7 or (_drv_norm(2) is not None and _drv_norm(3) is not None):
            sp = slow_speed(sp, e, de)
        # dead_zone 也必须跟着调：它在电压补偿之前先取整，
        # 少这一步会差 1 个速度单位（int(a*K) 和 int(a)*K 不是一回事）
        speed_control(dead_zone(sp - out), dead_zone(sp + out))
    else:
        # 没装 PID巡线：退回自带的 clamp，照常能跑
        motor.SetMotor(1, _drv_clamp(sp - out))
        motor.SetMotor(2, _drv_clamp(sp + out))
    if lost == 1 or gap == 1:
        # 脱线 / 虚线缺口这一拍不记误差：找回线时 e*0 不 > 0，积分从 0 重新开始
        #   （和 PID巡线 一致 —— 它脱线/缺口期间 _pid_last_err 也是 0）
        #   方向不用它记，_DRV_SIGN 已经单独存了
        _DRV_LAST = 0.0
        _DRV_WAS_LOST = 1
    else:
        _DRV_LAST = e
        _DRV_WAS_LOST = 0
    _DRV_FIRST = 0
    return e


def _drv_stop():
    # 只在「巡线 -> 停止」那一刻调一次。
    # 平时不要反复 SetMotor(0)，否则手动推车测编码时电机会一直刹着。
    motor.SetMotor(1, 0)
    motor.SetMotor(2, 0)
`;

        /**
         * 动作记录底层 —— 「动作记录」积木生成。
         *
         * 拖进程序就生效，不再要求控制器 E008 填 23。
         * 开关就是这个积木本身：要关掉就把积木从流程里拿掉（或放进不执行的分支）。
         * ★ 比赛前记得检查一遍：留着这个积木会停在记录界面等人点屏幕。
         *
         * 流程：每做完一步动作点「记录动作」存一条 -> 程序继续跑下一步 ->
         *       全部跑完点「完成」-> 清屏按顺序列出 序号 + 动作 + 数据。
         *
         * ★ 为什么编码 / 转角不用自己算「这一步走了多少」：
         *   PID巡线 的「走距离 / 转角度 / 巡线」积木在开头都会
         *   motor.SetMotorCode(1/2) 清零，动作做完读到的就是这一步的量。
         *   用「设置马达」自己拼的动作不会清零，读到的是累计值 ——
         *   也能看，只是数字会一直累加（第 5 步包含前 4 步）。
         *
         * ★ 类型自动判断，只决定汇总页显示哪个数，三个量都存着：
         *     舵机角度变过 -> 舵机
         *     |转角| >= 3°  -> 转角
         *     编码 != 0     -> 编码
         *   三个都没变就不占一条（防止误触把空记录塞进去）。
         */
        const REC_CORE = `
# ============================================================
#  动作记录 —— 由「数据测试」扩展自动生成
#
#  拖进程序就生效，不需要 E008 填 23。要关掉就把积木拿掉。
#
#  记录界面：五行实时数据 + 两个按钮
#     点某一行  = 追加一条该类型的记录，记完立刻返回让程序继续跑下一步
#     「重试并替换」= 用上一条的类型重新采样、替换最后一条
#                    （动作做歪了重跑一遍再点它，汇总里不会留一条错的）
#     「完成」  = 清屏按顺序列出全部记录
#     五行：编码 / 双轮转角 / 左轮转角 / 右轮转角 / 舵机
#     ★ 最后记录的那一行点亮、其余压暗 —— 「重试并替换」换的就是点亮那一行，
#       不用再记类型，一眼就知道按钮会改哪一项
#
#  汇总界面：逐条列出 + 底部按钮
#     点某一条 = 选中（变红），再点同一条 = 删除
#     「回放全部」= 从第一条到最后一条依次执行一遍（左键随时停）
#     「返回记录」回记录界面（左键也行）
#     超过一屏时底部变成「上页 / 下页 / 回放 / 返回」四个按钮
#
#  ★ 转角为什么分三种：和 PID巡线「转角度」积木的 mode 参数一一对应
#     mode 0 双轮   两轮反向，车身绕自己中心转，半径 轮距/2
#     mode 1 左单轮 只转左轮，绕右轮画弧，半径 轮距
#     mode 2 右单轮 只转右轮，绕左轮画弧，半径 轮距
#     三者「编码 -> 角度」的换算差一个系数，混着记会差 2 倍。
#     公式和 turn_counts() 反推一致：
#       双轮 = (L - R) * k    左轮 = L * k    右轮 = -R * k
#       k = 180 * 轮径 / (每圈编码 * 轮距)
# ============================================================

_AR_KIND = []        # 每条的类型：0 编码 / 1 双轮 / 2 左轮 / 3 右轮 / 4 舵机
_AR_VAL  = []        # 对应的数值
_AR_NAME = ["编码", "双轮转角", "左轮转角", "右轮转角", "舵机"]
_AR_PORT = 1         # 舵机端口（积木上选，0 = 不记）
_AR_PAGE = 0         # 汇总页当前页
_AR_LAST = -1        # 最后一次记录的类型：记录页点亮这一行、压暗其余
_AR_SEL  = -1        # 汇总页选中的条目（全局序号，-1 = 没选）
_AR_PANEL = 0        # 1 = 在任务面板的格子里跑（看完汇总直接回面板）
_AR_K    = 0.0       # 编码 -> 角度系数，进界面时算一次（见 _ar_k 的缓存）
_AR_DIM  = 0x4208    # 比 _UI_C_DIM 更暗一档：没选中的那几行用它


def _ar_enc():
    # 这一步的编码量：两轮绝对值的平均（倒着走也记正数）
    a = motor.GetMotorCode(1)
    b = motor.GetMotorCode(2)
    if a < 0:
        a = -a
    if b < 0:
        b = -b
    return int((a + b) / 2)


def _ar_k():
    # 编码 -> 角度 的系数，和 PID巡线 的 turn_counts() 反推是同一个式子
    #   k = 180 * 轮径 / (每圈编码 * 轮距)
    #
    # ★ 带缓存：记录页每帧要画双轮 / 左轮 / 右轮三个转角，每个都要 k，
    #   不缓存就是每帧 3 次 _ui_geo()（每次 3 个 rcu.GetData + E005）
    #   = 每帧 9 次读、10 帧/秒 90 次。算一次存起来就够了。
    #   进 record_actions 时清成 0，所以换了轮胎重跑程序就能生效。
    global _AR_K
    if _AR_K > 0.0:
        return _AR_K
    d, b = _ui_geo()
    mi = 0
    m = rcu.GetData(5)
    if m == 2:
        mi = 1
    elif m == 3:
        mi = 2
    _AR_K = 180.0 * d / (_UI_CPR_TAB[mi] * b)
    return _AR_K


def _ar_body_deg():
    # 车体转角 = (左 - 右) * k，和 _ui_body_deg() 同一个式子，
    # 但走缓存的 k，不每帧重读 E017 / E008 / E005
    return (motor.GetMotorCode(1) - motor.GetMotorCode(2)) * _ar_k()


def _ar_deg_left():
    # 左单轮转：只转左轮，车头绕右轮画弧，半径 = 轮距
    return motor.GetMotorCode(1) * _ar_k()


def _ar_deg_right():
    # 右单轮转：只转右轮。右轮正转 = 车头左转，所以取负号，
    # 这样三种转角都是「正 = 右转」，和「转角度」积木同号
    return -motor.GetMotorCode(2) * _ar_k()


def _ar_svo():
    # 数字舵机当前角度；端口填 0 或读失败都返回 -999
    if _AR_PORT <= 0:
        return -999.0
    try:
        return float(servo.GetMagneticServoDegree(_AR_PORT))
    except:
        return -999.0


def _ar_take(k, redo):
    # 记一条，k = 0 编码 / 1 双轮 / 2 左轮 / 3 右轮 / 4 舵机
    #   redo = 0 追加一条（点数据行）
    #   redo = 1 替换最后一条（点「重试并替换」，动作做歪了重跑一遍再记）
    #          ★ 重试时沿用上一条的类型：动作重跑一次还是同一个动作，
    #            类型不该变；这样汇总页里不会出现「错的旧值 + 新的对值」两条。
    #          ★ 一条都还没记过时没有「上一步」可换，调用方会先拦住并提示。
    #   返回 1 = 记到了，-1 = 舵机读不到，0 = 其它失败
    global _AR_LAST
    n = len(_AR_KIND)
    if redo == 1 and n > 0:
        k = _AR_KIND[n - 1]
    else:
        redo = 0
    if k == 0:
        v = float(_ar_enc())
    elif k == 1:
        v = _ar_body_deg()
    elif k == 2:
        v = _ar_deg_left()
    elif k == 3:
        v = _ar_deg_right()
    else:
        v = _ar_svo()
        if v < -900.0:
            return -1
    if redo == 1:
        _AR_VAL[n - 1] = v
    else:
        _AR_KIND.append(k)
        _AR_VAL.append(v)
    _AR_LAST = k
    return 1


def _ar_line(i):
    # 一条记录的显示文字（不含序号）
    k = _AR_KIND[i]
    if k == 0:
        return "编码 " + _ui_i(_AR_VAL[i], 5)
    if k == 4:
        return "舵机 " + _ui_i(_AR_VAL[i], 3) + "°"
    return _AR_NAME[k] + " " + _ui_s1(_AR_VAL[i]) + "°"


# ============================================================
#  回放 —— 把记录下来的条目从上到下依次执行一遍
#
#  ★ 为什么自己写走/转，不调「PID巡线」的 go_dist / turn_angle：
#    那两个函数只在拖了巡线积木时才会被注入到程序里。只拖「动作记录」
#    的人一按回放就 NameError。这里自带一套编码闭环，自包含。
#    换算用的还是同一套几何（_ui_geo 读 E017/E008，_UI_CPR_TAB 按 E005），
#    所以角度和巡线扩展的 turn_counts() 是同一个数。
# ============================================================

_AR_SPD = 50         # 回放速度（记录里没存速度，统一用这个）
# 单步超时（秒）：打滑 / 顶住不动时编码不涨，不能死等。
#   ★ 不能写死一个常数：走 5000 编码（两米多）本来就要十几秒，
#     固定 8 秒会在半路被掐断，车停在赛道中间。
#     所以按「基准 + 编码量 / 最慢速度」算：200 编码/秒 是很保守的估计，
#     实际车跑得比它快，正常走线不会碰到这个上限。
_AR_TO   = 3.0
_AR_RATE = 200.0


def _ar_counts(deg, mode):
    # 车体转角（度）-> 驱动轮要走的编码值
    #   和 turn_counts() 反推一致：双轮转半径 轮距/2，单轮转半径 轮距
    k = _ar_k()
    if k <= 0.0:
        return 0
    a = deg
    if a < 0.0:
        a = -a
    if a > 180.0:
        a = 180.0
    if mode == 0:
        return a / (2.0 * k)
    return a / k


def _ar_walk(cnt, spd):
    # 直线走 cnt 个编码（正数 = 前进），两轮同速闭环
    #   剩得少就减速，否则惯性冲过头 —— 走 1500 冲成 1560 就白记了
    if cnt <= 0:
        return 0
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    tmax = _AR_TO + cnt / _AR_RATE
    t = 0.0
    while True:
        a = motor.GetMotorCode(1)
        b = motor.GetMotorCode(2)
        if a < 0:
            a = -a
        if b < 0:
            b = -b
        left = cnt - (a + b) // 2
        if left <= 0:
            break
        s = spd
        if left < 100:
            s = spd * left // 100
            if s < 15:
                s = 15
        motor.SetMotor(1, s)
        motor.SetMotor(2, s)
        rcu.SetWaitForTime(0.01)
        t = t + 0.01
        if t > tmax:
            break
        if rcu.GetLeftButton():
            break
    motor.SetMotor(1, 0)
    motor.SetMotor(2, 0)
    return 1


def _ar_turn(deg, mode, spd):
    # 按模式闭环转 deg 度（正 = 右转），和「转角度」积木同号同几何
    #   mode 0 双轮   左轮正 / 右轮反
    #   mode 1 左单轮 只转左轮
    #   mode 2 右单轮 只转右轮（右轮反转才是右转）
    n = _ar_counts(deg, mode)
    if n < 0.5:
        return 0
    n = int(n + 0.5)
    if n <= 0:
        return 0
    sgn = 1
    if deg < 0.0:
        sgn = -1
    target = n * sgn
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    tmax = _AR_TO + n / _AR_RATE
    t = 0.0
    while True:
        if mode == 0:
            done = (motor.GetMotorCode(1) - motor.GetMotorCode(2)) // 2
        elif mode == 1:
            done = motor.GetMotorCode(1)
        else:
            done = -motor.GetMotorCode(2)
        left = target - done
        # left 和 sgn 同号才继续转；冲过头（异号）就停
        if left * sgn <= 0:
            break
        rem = left * sgn
        s = spd
        if rem < 80:
            s = spd * rem // 80
            if s < 12:
                s = 12
        if mode == 0:
            motor.SetMotor(1, s * sgn)
            motor.SetMotor(2, -s * sgn)
        elif mode == 1:
            motor.SetMotor(1, s * sgn)
            motor.SetMotor(2, 0)
        else:
            motor.SetMotor(1, 0)
            motor.SetMotor(2, -s * sgn)
        rcu.SetWaitForTime(0.01)
        t = t + 0.01
        if t > tmax:
            break
        if rcu.GetLeftButton():
            break
    motor.SetMotor(1, 0)
    motor.SetMotor(2, 0)
    return 1


def _ar_servo(deg):
    # 数字舵机转到 deg（回放用）
    #   只发数字舵机的指令：模拟舵机（180 度 / 小型）没有位置反馈，
    #   记的时候本来就记不到，汇总里也不会有舵机条目
    if _AR_PORT <= 0:
        return 0
    try:
        servo.SetMagneticServoDegreeSpeed(_AR_PORT, int(deg), 40)
    except:
        return 0
    t = 0.0
    while t < 1.5:
        rcu.SetWaitForTime(0.05)
        t = t + 0.05
        try:
            cur = servo.GetMagneticServoDegree(_AR_PORT)
        except:
            break
        if cur < -900.0:
            break
        d = cur - deg
        if d < 0:
            d = -d
        if d <= 2.0:
            break
        if rcu.GetLeftButton():
            break
    return 1


def _ar_play(sh):
    # 从第一条到最后一条依次执行。左键随时停，每步之间停 0.15 秒
    n = len(_AR_KIND)
    if n == 0:
        return 0
    i = 0
    while i < n:
        k = _AR_KIND[i]
        v = _AR_VAL[i]
        _ui_head("回放中")
        rcu.SetDisplayStringXY(12, 36, "第 " + str(i + 1) + " / " + str(n) + " 条", _UI_C_DIM, 0x0000, 0)
        rcu.SetDisplayStringXY(12, 58, _ar_line(i), _UI_C_TXT, 0x0000, 0)
        _ui_bar(84, i * 100 // n, sh)
        _ui_foot("左键 停止回放", sh)
        if k == 0:
            _ar_walk(int(v), _AR_SPD)
        elif k == 1:
            _ar_turn(v, 0, _AR_SPD)
        elif k == 2:
            _ar_turn(v, 1, _AR_SPD)
        elif k == 3:
            _ar_turn(v, 2, _AR_SPD)
        else:
            _ar_servo(v)
        if rcu.GetLeftButton():
            break
        rcu.SetWaitForTime(0.15)
        i = i + 1
    # 收尾：停在屏幕上让人看清是跑完了还是被停掉了
    _ui_head("回放结束")
    if i >= n:
        _ui_bar(84, 100, sh)
        rcu.SetDisplayStringXY(12, 40, "完成 共 " + str(n) + " 步", _UI_C_OK, 0x0000, 0)
    else:
        _ui_bar(84, i * 100 // n, sh)
        rcu.SetDisplayStringXY(12, 40, "已停止 第 " + str(i + 1) + " 步", _UI_C_BAD, 0x0000, 0)
    _ui_foot("稍候自动回汇总", sh)
    rcu.SetWaitForTime(1.2)
    return 1


def _ar_fit(s, px):
    # 右侧补空格到接近 px 像素宽（ASCII 8px / 中文 16px，按 _ui_w 算）
    #   ★ 不能用 _ui_pad(s, n)：那是按「字符个数」补的，中文一个字占 16px，
    #     补到 30 个字符在 240 宽的屏上会写到 312px 越界，旧字也擦不干净。
    #   ★ 用 " " * k 一次补齐（原来 while 逐个加空格，每轮新建一次字符串）；
    #     向下取整，保证补完不超过 px，不会顶出屏幕右边界
    s = str(s)
    w = _ui_w(s)
    if w < px:
        s = s + " " * ((px - w) // 8)
    return s


def _ar_list(sh):
    # 汇总页：清屏 -> 标题 -> 按顺序逐条列出
    #   点某一条 = 选中（整行变红），再点同一条 = 删除它
    #   底部「返回记录」回记录界面（左键也行，还能接着记，不清空）
    #   超过一屏时底部变成「上页 / 下页 / 回放 / 返回」四个按钮
    #
    #   ★ 只在进页面 / 翻页 / 删除 / 回放结束时整屏重画：
    #     以前 while 里每帧 _ui_head()（SetLCDClear 全清屏）再重画所有字，
    #     10 帧/秒整屏闪，字还没画完下一轮又清了，看起来一直在闪、点不动。
    #     现在选中/取消只擦列表区重画列表，底栏提示原地覆盖。
    global _AR_PAGE, _AR_SEL, _AR_LAST
    sw = _UI_SW
    # 列表区 / 按钮区：E6 一屏 9 条，M6 一屏 5 条（M6 屏矮，还得留按钮）
    if sh <= 240:
        per = 5
        LY = 32
        DY = 22
        BY = 154
        BH = 34
    else:
        per = 9
        LY = 34
        DY = 22
        BY = 240
        BH = 36
    BW = sw - 24
    # 按钮宽度：1 页时两个（回放全部 / 返回记录），多页时四个（上页 下页 回放 返回）
    BW2 = (BW - 6) // 2
    BW4 = (BW - 18) // 4

    def _lst_pages():
        n = len(_AR_KIND)
        p = (n + per - 1) // per
        if p < 1:
            p = 1
        return n, p

    def _lst_foot(tip):
        # 底栏那行字原地擦掉重写（写空格才算擦，这块屏不会自动清旧字）
        rcu.SetDisplayStringXY(8, sh - 22, _ar_fit(tip, sw - 16), _UI_C_DIM, 0x0000, 0)

    def _lst_clear():
        # 擦列表区：每行写 30 个空格（240px 宽）
        k = 0
        while k < per:
            rcu.SetDisplayStringXY(8, LY + k * DY, _ar_fit("", sw - 16), _UI_C_TXT, 0x0000, 0)
            k = k + 1

    def _lst_rows():
        n, pages = _lst_pages()
        _lst_clear()
        if n == 0:
            rcu.SetDisplayStringXY(12, LY, "还没有记录", _UI_C_DIM, 0x0000, 0)
        y = LY
        i = _AR_PAGE * per
        while i < n and i < (_AR_PAGE + 1) * per:
            if i == _AR_SEL:
                c = _UI_C_BAD
            else:
                c = _UI_C_TXT
            rcu.SetDisplayStringXY(12, y, _ar_fit(str(i + 1) + " " + _ar_line(i), sw - 24), c, 0x0000, 0)
            y = y + DY
            i = i + 1
        if _AR_SEL >= 0:
            _lst_foot("再点一次删除 · 点空白取消")
        else:
            _lst_foot("点条目选中 · 左键返回")

    def _lst_all():
        global _AR_PAGE, _AR_SEL
        n, pages = _lst_pages()
        if _AR_PAGE >= pages:
            _AR_PAGE = pages - 1
        if _AR_PAGE < 0:
            _AR_PAGE = 0
        if _AR_SEL >= n:
            _AR_SEL = -1
        _ui_head("动作记录 共 " + str(n) + " 步")
        # 页码放标题栏右侧（底栏要留给「点条目选中 / 再点删除」的提示）
        if pages > 1:
            rcu.SetDisplayStringXY(sw - 56, 6, str(_AR_PAGE + 1) + "/" + str(pages), _UI_C_HI, 0x0000, 0)
        if n == 0:
            rcu.SetDisplayStringXY(12, LY, "还没有记录", _UI_C_DIM, 0x0000, 0)
        y = LY
        i = _AR_PAGE * per
        while i < n and i < (_AR_PAGE + 1) * per:
            if i == _AR_SEL:
                c = _UI_C_BAD
            else:
                c = _UI_C_TXT
            rcu.SetDisplayStringXY(12, y, _ar_fit(str(i + 1) + " " + _ar_line(i), sw - 24), c, 0x0000, 0)
            y = y + DY
            i = i + 1
        if pages > 1:
            _ui_btn(12, BY, BW4, BH, _UI_C_TITLE)
            _ui_ctext(12, BY + (BH - 16) // 2, BW4, "上页", _UI_C_TXT)
            _ui_btn(12 + BW4 + 6, BY, BW4, BH, _UI_C_TITLE)
            _ui_ctext(12 + BW4 + 6, BY + (BH - 16) // 2, BW4, "下页", _UI_C_TXT)
            _ui_btn(12 + 2 * (BW4 + 6), BY, BW4, BH, _UI_C_OK)
            _ui_ctext(12 + 2 * (BW4 + 6), BY + (BH - 16) // 2, BW4, "回放", _UI_C_TXT)
            _ui_btn(12 + 3 * (BW4 + 6), BY, BW4, BH, _UI_C_TITLE)
            _ui_ctext(12 + 3 * (BW4 + 6), BY + (BH - 16) // 2, BW4, "返回", _UI_C_TXT)
        else:
            if n == 0:
                _ui_btn(12, BY, BW2, BH, _UI_C_DIM)
                _ui_ctext(12, BY + (BH - 16) // 2, BW2, "回放全部", _UI_C_DIM)
            else:
                _ui_btn(12, BY, BW2, BH, _UI_C_OK)
                _ui_ctext(12, BY + (BH - 16) // 2, BW2, "回放全部", _UI_C_TXT)
            _ui_btn(12 + BW2 + 6, BY, BW2, BH, _UI_C_TITLE)
            _ui_ctext(12 + BW2 + 6, BY + (BH - 16) // 2, BW2, "返回记录", _UI_C_TXT)
        if _AR_SEL >= 0:
            _lst_foot("再点一次删除 · 点空白取消")
        else:
            _lst_foot("点条目选中 · 左键返回")

    _lst_all()
    while True:
        n, pages = _lst_pages()
        if rcu.GetLeftButton():
            # 等抬手再返回：否则回到记录页时手指还没松，
            # 记录页顶部的「左键跳过」会立刻把这一步跳掉
            m = 0
            while rcu.GetLeftButton() and m < 20:
                rcu.SetWaitForTime(0.05)
                m = m + 1
            _AR_SEL = -1
            return
        tx, ty = _ui_touch()
        if tx > 0:
            if BY <= ty and ty <= BY + BH:
                # 底部按钮
                if pages > 1:
                    if tx < 12 + BW4 + 6:
                        _AR_PAGE = _AR_PAGE - 1
                        if _AR_PAGE < 0:
                            _AR_PAGE = pages - 1
                        _AR_SEL = -1
                        _lst_all()
                    elif tx < 12 + 2 * (BW4 + 6):
                        _AR_PAGE = _AR_PAGE + 1
                        if _AR_PAGE >= pages:
                            _AR_PAGE = 0
                        _AR_SEL = -1
                        _lst_all()
                    elif tx < 12 + 3 * (BW4 + 6):
                        # 回放：从第一条到最后一条依次执行
                        _AR_SEL = -1
                        _ar_play(sh)
                        _lst_all()
                    else:
                        _AR_SEL = -1
                        return
                else:
                    if tx < 12 + BW2 + 6:
                        _AR_SEL = -1
                        if len(_AR_KIND) == 0:
                            # 按钮是暗的，但手指还是可能点到：给个明确提示
                            rcu.SetDisplayStringXY(8, sh - 22, _ar_fit("还没有记录可回放", sw - 16), _UI_C_BAD, 0x0000, 0)
                            rcu.SetWaitForTime(1.0)
                            _lst_foot("点条目选中 · 左键返回")
                        else:
                            _ar_play(sh)
                            _lst_all()
                    else:
                        _AR_SEL = -1
                        return
            elif LY <= ty and ty < LY + per * DY:
                # 列表区：第一次选中，第二次删除
                i = _AR_PAGE * per + (ty - LY) // DY
                if i < n:
                    if _AR_SEL == i:
                        _AR_KIND.pop(i)
                        _AR_VAL.pop(i)
                        _AR_SEL = -1
                        # ★ 删掉的是最后一条时，「重试并替换」换的对象变了，
                        #   记录页点亮的那一行也得跟着换。不同步的话会出现
                        #   「界面亮着双轮、按下去改的是编码」这种误导。
                        if len(_AR_KIND) == 0:
                            _AR_LAST = -1
                        else:
                            _AR_LAST = _AR_KIND[len(_AR_KIND) - 1]
                        _lst_all()
                        rcu.SetDisplayStringXY(8, sh - 22, _ar_fit("已删 第 " + str(i + 1) + " 条", sw - 16), _UI_C_BAD, 0x0000, 0)
                        rcu.SetWaitForTime(0.6)
                        _lst_rows()
                    else:
                        _AR_SEL = i
                        _lst_rows()
                else:
                    _AR_SEL = -1
                    _lst_rows()
            else:
                _AR_SEL = -1
                _lst_rows()
        rcu.SetWaitForTime(0.05)


def record_actions(port, sh, panel=0):
    # 积木入口。拖进程序就生效，不再检查 E008。
    #
    #   panel = 1 表示这个积木在任务面板的格子里：
    #     面板点完格子是「阻塞调用任务函数」的，执行期间面板不画屏、不轮询触摸，
    #     所以这里再开一套触摸界面不会打架。panel 只影响一件事 ——
    #     点「完成」看完汇总之后是回面板（1）还是回记录界面（0）。
    global _AR_PORT, _AR_PAGE, _AR_SEL, _AR_PANEL, _AR_K

    _AR_PORT = int(port)
    _AR_PAGE = 0
    _AR_SEL = -1
    _AR_PANEL = int(panel)
    _AR_K = 0.0        # 清掉几何缓存：每次进界面重读一次 E017/E008/E005

    sh = int(sh)
    sw = _UI_SW

    # ---- 版式 ----
    #   步数放在标题栏右侧，省出一整行（M6 只有 240 高，五行 + 两个按钮挤不下）
    #   五行数据每行左边一条竖条 = 这行能点，点哪行追加哪一条
    #   两个按钮：「重试并替换」= 用上一条的类型重采一次、替换最后一条，
    #             「完成」= 看汇总
    #     E6/E7 竖屏 240x320：按钮上下排，宽 216，高 44 / 38
    #     M6 横屏 320x240：屏矮，按钮并排，各 152x36
    if sh <= 240:
        Y1 = 30
        DY = 22
        Y_LINE = 144
        B1X = 6
        B1Y = 158
        B1W = 152
        B1H = 36
        B2X = 162
        B2Y = 158
        B2W = 152
        B2H = 36
    else:
        Y1 = 32
        DY = 30
        Y_LINE = 176
        B1X = 12
        B1Y = 186
        B1W = sw - 24
        B1H = 44
        B2X = 12
        B2Y = 238
        B2W = sw - 24
        B2H = 38
    XV = int(sw * 0.62)
    Y2 = Y1 + DY
    Y3 = Y2 + DY
    Y4 = Y3 + DY
    Y5 = Y4 + DY

    def _ar_c(i):
        # 这一行用哪三种颜色（标签 / 数值 / 左侧竖条）
        #   一条都没记过 -> 全部正常亮度（否则一进来满屏灰，像坏了）
        #   最后记的那一行 -> 点亮（标签白、数值黄、竖条青）
        #   其余 -> 压暗，一眼看出「重试并替换」换的是哪一项
        if len(_AR_KIND) == 0:
            return _UI_C_DIM, _UI_C_TXT, _UI_C_TITLE
        if i == _AR_LAST:
            return _UI_C_TXT, _UI_C_HI, _UI_C_TITLE
        return _UI_C_DIM, _UI_C_DIM, _AR_DIM

    def _ar_put(x, y, s, c):
        # 写一行字；出错只丢这一行，不中断整个界面
        try:
            rcu.SetDisplayStringXY(x, y, s, c, 0x0000, 0)
            return 1
        except:
            return 0

    def _ar_foot(tip):
        # 底栏那行字原地擦掉重写（写空格才算擦，这块屏不会自动清旧字）
        #   ★ 宽度留到 sw-24（x=8 起写，右端不超过 sw-8），不顶屏幕右边界
        _ar_put(8, sh - 22, _ar_fit(tip, sw - 24), _UI_C_DIM)

    def _ar_say(s, c):
        # 状态提示临时占用底栏：按像素补空格写满整行，把旧提示盖掉
        _ar_put(8, sh - 22, _ar_fit(s, sw - 24), c)

    def _ar_static():
        # 整屏画一次：标题 / 标签 / 按钮 / 底栏 / 数值
        # ★ 以前 while 里每帧 _ui_head() 全清屏重画（10 帧/秒闪屏，字没画完又清掉），
        #   现在只在进界面 / 从汇总页回来时画一次，之后原地刷新数值。
        # ★ 每一行都走 _ar_put（内部 try）：屏幕接口在个别字符串上出错时
        #   只少那一行，按钮、数值列和后面的触摸循环照常 ——
        #   以前一处抛异常整个函数退出，屏幕停在半成品、也点不动
        _ui_head("动作记录")
        _ar_put(sw - 96, 6, _ar_fit("已记 " + str(len(_AR_KIND)) + " 步", 88), _UI_C_HI)
        c = _ar_c(0)
        _ar_put(12, Y1, "编码", c[0])
        c = _ar_c(1)
        _ar_put(12, Y2, "双轮转角", c[0])
        c = _ar_c(2)
        _ar_put(12, Y3, "左轮转角", c[0])
        c = _ar_c(3)
        _ar_put(12, Y4, "右轮转角", c[0])
        c = _ar_c(4)
        _ar_put(12, Y5, "舵机", c[0])
        _ui_rule(Y_LINE)
        # 一条都没记过时按钮画成「不可用」外观（灰边灰字）：
        # 没有上一步可替换，按下去也只会提示「先点一行」
        if len(_AR_KIND) == 0:
            _ui_btn(B1X, B1Y, B1W, B1H, _UI_C_DIM)
            if _ui_ctext(B1X, B1Y + (B1H - 16) // 2, B1W, "重试并替换", _UI_C_DIM) == 0:
                _ar_put(B1X + 12, B1Y + (B1H - 16) // 2, "RETRY", _UI_C_DIM)
        else:
            _ui_btn(B1X, B1Y, B1W, B1H, _UI_C_OK)
            if _ui_ctext(B1X, B1Y + (B1H - 16) // 2, B1W, "重试并替换", _UI_C_TXT) == 0:
                _ar_put(B1X + 12, B1Y + (B1H - 16) // 2, "RETRY", _UI_C_TXT)
        _ui_btn(B2X, B2Y, B2W, B2H, _UI_C_TITLE)
        if _ui_ctext(B2X, B2Y + (B2H - 16) // 2, B2W, "完成 · 看汇总", _UI_C_TXT) == 0:
            _ar_put(B2X + 12, B2Y + (B2H - 16) // 2, "DONE", _UI_C_TXT)
        # 底栏只放得下 160px 左右（240 宽的屏），「重试」靠按钮文字自己说明
        _ar_foot("点行记录 · 左键跳过")
        _ar_refresh()

    def _ar_refresh():
        # 只刷新右侧数值列（固定 9 个字符宽，位数变少也不会留旧数字）
        #   ★ 每行单独 try：某一路读编码 / 算角度出错只空这一行，不拖垮整个界面
        c = _ar_c(0)
        try:
            _ar_put(XV, Y1, _ui_pad(_ui_i(_ar_enc(), 6), 9), c[1])
        except:
            pass
        c = _ar_c(1)
        try:
            _ar_put(XV, Y2, _ui_pad(_ui_s1(_ar_body_deg()) + "°", 9), c[1])
        except:
            pass
        c = _ar_c(2)
        try:
            _ar_put(XV, Y3, _ui_pad(_ui_s1(_ar_deg_left()) + "°", 9), c[1])
        except:
            pass
        c = _ar_c(3)
        try:
            _ar_put(XV, Y4, _ui_pad(_ui_s1(_ar_deg_right()) + "°", 9), c[1])
        except:
            pass
        c = _ar_c(4)
        _ar_s = _ar_svo()
        if _ar_s > -900.0:
            _ar_put(XV, Y5, _ui_pad(_ui_i(_ar_s, 4) + "°", 9), c[1])
        else:
            _ar_put(XV, Y5, _ui_pad("  --", 9), _UI_C_DIM)

    try:
        _ar_static()
    except:
        pass
    while True:
        # ★ 循环体整体兜底：任何一步抛异常都不退出，下一拍接着轮询触摸
        try:
            # 左键 = 跳过这一步：不记录，直接让程序往下跑
            #   ★ 先等抬手：从汇总页按左键返回时手指还没松，不等待会被当成跳过
            if rcu.GetLeftButton():
                m = 0
                while rcu.GetLeftButton() and m < 20:
                    rcu.SetWaitForTime(0.05)
                    m = m + 1
                return 1
            tx, ty = _ui_touch()
            if tx > 0:
                # 1) 先看落在哪一行（行高 DY，上下各让 2px，防相邻行误触）
                hit = -1
                i = 0
                while i < 5:
                    yy = Y1 + i * DY
                    if yy - 2 <= ty and ty <= yy + DY - 4:
                        hit = i
                    i = i + 1
                if hit >= 0:
                    r = _ar_take(hit, 0)
                    if r == 1:
                        _ar_say("已记 " + str(len(_AR_KIND)) + " · " + _AR_NAME[hit], _UI_C_OK)
                        rcu.SetWaitForTime(0.6)
                        return 1
                    _ar_say("舵机读不到（模拟舵机不支持）", _UI_C_BAD)
                    rcu.SetWaitForTime(1.2)
                    _ar_foot("点行记录 · 左键跳过")
                elif B1X <= tx and tx <= B1X + B1W and B1Y <= ty and ty <= B1Y + B1H:
                    # 「重试并替换」：用上一条的类型重采一次、替换最后一条。
                    n0 = len(_AR_KIND)
                    if n0 == 0:
                        _ar_say("还没有记录 · 先点上面一行", _UI_C_BAD)
                        rcu.SetWaitForTime(1.2)
                        _ar_foot("点行记录 · 左键跳过")
                    else:
                        r = _ar_take(0, 1)
                        if r == 1:
                            _ar_say("已重记 " + str(n0) + " · " + _AR_NAME[_AR_KIND[n0 - 1]], _UI_C_OK)
                            rcu.SetWaitForTime(0.6)
                            return 1
                        _ar_say("舵机读不到（模拟舵机不支持）", _UI_C_BAD)
                        rcu.SetWaitForTime(1.2)
                        _ar_foot("点行记录 · 左键跳过")
                elif B2X <= tx and tx <= B2X + B2W and B2Y <= ty and ty <= B2Y + B2H:
                    # 「完成」：进汇总
                    try:
                        _ar_list(sh)
                    except:
                        pass
                    _AR_PAGE = 0
                    if _AR_PANEL == 1:
                        # 面板里：看完汇总就回面板，接着跑这一格后面的积木
                        return 1
                    try:
                        _ar_static()
                    except:
                        pass
        except:
            pass
        try:
            _ar_refresh()
        except:
            pass
        try:
            rcu.SetWaitForTime(0.05)
        except:
            pass
    return 1
`;

        const SITE_CORE = `
# ============================================================
#  场地学习  —— 由「数据测试」扩展自动生成
#
#  积木只有一句「场地学习 每组扫描 [N] 秒」，进去以后是一屏两个按钮，
#  按控制器 E007 自动切换（不用在积木里选模式）：
#
#      E007 = 7  循迹卡 BE-1149
#          按钮① 扫描 CH3 4 5      中间三路，巡线误差来源
#          按钮② 扫描 CH1 2 6 7    外侧四路，只做路口判断
#
#      E007 = 其它（4 光电 P1~P4）
#          按钮① 扫描 P2 P3        巡线误差来源，两路必须同款
#          按钮② 扫描 P1 P4        外侧两路，只做路口判断
#
#  为什么一定要分两组扫：
#    P2/P3（CH3/4/5）是误差来源，两路灵敏度必须一致。混用两款光电时弱的那一路
#    动态范围被压窄，误差被强的一路单向主导，车就一直朝一边转（这就是「扫不到线」）。
#    外侧两路只走二值 + 各自阈值，灵敏度不同完全没影响。
#    一次扫全部会被最弱的那一路把结果拉下来，混用怎么学都「不合格」；
#    分组后各管各的，互不覆盖，两组都能单独判断行不行。
#
#  操作：点按钮 -> 只扫这一组（另一组数据原样保留）-> 结果页
#        点屏幕回菜单继续扫另一组，按左键退出（数据已经存好，退出不影响）
#
#  采样算法（4 光电和循迹卡共用 _site_calc）：
#      lo / hi = P10 / P90      截掉两端各 10% 的异常样本，比 min/max 抗噪
#      阈值     = 1D k-means(k=2) 迭代到两类样本均值的中点
#      黑白两侧样本都占 15% 以上才算「扫到了」，否则判失败
#
#  写到哪里（断电不丢，重跑程序不用再学）：
#      4 光电：阈值   -> sensor.SetLightSensorThreshold(端口, 阈值)
#              黑白差 -> E011~E014（P1~P4 各一个地址）
#              读的一方用「中点 ± 黑白差/2」还原压线值和底色值
#      循迹卡：阈值   -> trace.SetTraceV2Threshold(端口, 通道, 阈值)（0~255）
#
#  E001~E007 是官方的「用户自由存放数据区」，明文、可读可写；
#  E025 之后是加密的学习值，写了会让官方程序算错，所以只动 E011~E014。
#  ★ E004 现在是「轮胎类型」（1 小轮胎 / 2 大轮胎），所以黑白差从 E001 挪到 E011。
# ============================================================

_SITE_MIN_SPAN = 200        # 4 光电：单路黑白差小于这个 -> 这一路算没扫到（混用弱路常在这附近）
_SITE_TRACE_MIN = 40        # 循迹卡：单通道黑白差小于这个算没扫到（8 位量程 0~255）
_SITE_TRACE_MIN12 = 400     # 循迹卡 12 位量程（0~4095）时的门槛（约 10% 满量程）
_SITE_SPAN_REL = 45         # 4 光电：P2/P3 黑白差差太多（小的不到大的 45%）-> 判「混用不同款」
_SITE_TRACE_PORT = 1        # 循迹卡插在哪个端口（P1~P8）


def _site_trace_min(hi):
    # 单通道黑白差门槛：按读数高位判断量程（8 位 0~255 / 12 位 0~4095）
    if hi > 255:
        return _SITE_TRACE_MIN12
    return _SITE_TRACE_MIN

# ---- 「让车记住」：扫完把黑白差写进控制器的用户自由存放区 ----
#   E001~E007 是官方的「用户自由存放数据区」，明文、可读可写、断电不丢；
#   E025 之后的学习值是加密的（芯片 ID 异或），写了官方程序反而会算错，绝对不要碰。
#   这里只占 E011~E014（对应 P1~P4），每路存一个「黑白差」：
#       中点（压线+底色)/2 已经由 sensor.SetLightSensorThreshold 存好了，
#       两个数合起来就能还原「压线光值」和「底色光值」，4 个地址刚好够 4 路。
#       存的是绝对值，黑白方向由读的一方按自己的「巡线颜色」判断。
_SITE_SPAN_BASE = 11        # 起始地址：P1~P4 -> E011~E014（E004 让给轮胎类型了）
_SITE_SPAN_MAX = 4095       # 12 位 ADC 满量程（0~4095），超出按满量程存

# 本次运行里哪一组已经扫成功（0 = 还没扫，1 = 已学）
#   只用来在菜单页标「已学」，以及结果页提示「另一组也扫一遍」。
#   不写进控制器：换一组场地本来就该重扫，重跑程序后重新从 0 开始更不容易搞混。
_SITE_DONE = [0, 0]


def _site_has_tune():
    # 程序里拖了「自动整定PID」积木吗？
    #   那块积木会在模块级定义 autotune_pid；没拖的话名字不存在 -> NameError。
    #   用来决定菜单页要不要提示「左键退出 下一块自动整定」。
    #   ★ 只提示，不调用 —— 场地学习不负责替用户启动整定。
    try:
        _f = autotune_pid
        return 1
    except:
        return 0


def _site_done_tip(group):
    # 结果页成功时的下一步：另一组还没扫就先提醒，别让人以为学完了
    if _SITE_DONE[1 - group] == 0:
        return "已记住 另一组也扫一遍"
    return "已记住 两组都学完"


def _site_trace_state():
    # 读 7 路模拟值判断循迹卡在不在：
    #   1 = 卡在读（有数据）
    #   2 = 没插卡（I2C 无应答，读回 0xFF = 255）
    #   0 = 未知（全 0 / 超量程 / 读失败）
    #   ★ 模拟值只有 8 位（0~255）时，白底/全白本来就可能是 7 路全 255，
    #     不能直接当「没插卡」。用命令 9 的 7 位状态位图区分：
    #     卡在：位图 0~127；没插卡：I2C 读回 0xFF = 255。
    try:
        s = 0
        all255 = 1
        for i in range(1, 8):
            v = trace.GetTraceV2I2C(_SITE_TRACE_PORT, 20 + i)
            if v < 0 or v > 4095:
                return 0
            if v != 255:
                all255 = 0
            s = s + v
        if s == 0:
            return 0
        if all255 == 1:
            try:
                b = trace.GetTraceV2I2C(_SITE_TRACE_PORT, 9)
                if b >= 0 and b <= 127:
                    return 1
            except:
                pass
            return 2
        return 1
    except:
        return 0


def _site_mode(mode):
    # mode: 0 = 自动（读 E007 + 实测兜底），4 = 强制 4 光电，7 = 强制循迹卡
    if mode == 4:
        return 4
    if mode == 7:
        return 7
    m = rcu.GetData(7)
    if m == 4:
        # E007 明确写了 4 光电：照它走
        return 4
    st = _site_trace_state()
    if m == 7:
        # E007 写了循迹卡但卡根本没应答（7 路全读回 255）-> 按 4 光电走。
        #   以前这里死认 E007=7，4 光电的车会进循迹卡菜单扫 7 路 255，
        #   屏幕上数字永远不变，看起来就是「扫不到光电」。
        if st == 2:
            return 4
        return 7
    # E007 没填：卡真能读到数据才按循迹卡走，否则按 4 光电
    if st == 1:
        return 7
    return 4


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


def _site_beep(n):
    # 提示音：成功两声、失败三声（跟设置程序的「do re mi」/「滴滴滴」是一个意思）
    for i in range(n):
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(0.08)
        rcu.SetInBeep(0)
        rcu.SetWaitForTime(0.12)


def _site_hold():
    # 结果停在屏幕上等你看完（点屏幕 / 按左键继续，最多 30 秒）
    t = 0
    while t < 600:
        if rcu.GetTouchScreen():
            break
        if rcu.GetLeftButton():
            break
        rcu.SetWaitForTime(0.05)
        t = t + 1
    # 等手指抬起来再返回：否则回到菜单时这一下按压会被当成「点了按钮」，
    # 一路连击下去，结果页根本看不清
    n = 0
    while rcu.GetTouchScreen() and n < 40:
        rcu.SetWaitForTime(0.05)
        n = n + 1



# ---------------- 分组扫描：P2P3 / P1P4 ----------------
# 为什么要分组：
#   4 光电里 P2 / P3 才是巡线误差的来源，这两路必须灵敏度一致（同款），
#   否则归一化后弱的一路动态范围被压窄，误差会被强的一路单向主导，车一直朝一边转。
#   P1 / P4 只做路口判断，走的是二值 + 各自阈值，灵敏度不同完全没影响。
#   一次扫 4 路时会被最弱的那一路把总分拉下来，混用怎么学都「不合格」；
#   分成两组各管各的，就都能量出「这一组到底行不行」，而且互不覆盖。

def _site_scan_idx(group):
    # group: 0 = P2/P3（误差来源），1 = P1/P4（路口判断）
    if group == 1:
        return [0, 3]
    return [1, 2]


def _site_scan_one(lo, hi, okc):
    # 单路能不能用：扫到黑白两侧、黑白差够大、两端都在量程内
    if okc != 1:
        return 0
    span = hi - lo
    if span < _SITE_MIN_SPAN:
        return 0
    mid = (lo + hi) // 2
    half = span // 2
    if mid - half < 0 or mid + half > 4095:
        return 0
    return 1


def _site_scan_advice(group, code):
    # code: 1 = 没压线  2 = 黑白差太小  3 = 两路差太多  0 = 其它
    if code == 1:
        if group == 1:
            return "车往左偏一趟 再往右偏"
        return "车要压到线 再左右移动"
    if code == 2:
        return "降低安装高度 或 擦探头"
    if code == 3:
        return "P2 P3 要装同款光电"
    return "重试一次"


def _site_scan_run(group, seconds, sh):
    # 采样本 + 判定，返回 (ok, why, lo, hi, thr, okc)
    idx = _site_scan_idx(group)
    if group == 1:
        head = "扫描 P1 P4"
        tip = "车往左偏一趟 再往右偏"
        na = "P1"
        nb = "P4"
    else:
        head = "扫描 P2 P3"
        tip = "车放线上 慢慢左右移动"
        na = "P2"
        nb = "P3"
    _ui_head(head)
    rcu.SetDisplayStringXY(8, 34, tip, _UI_C_HI, 0x0000, 0)
    if sh < 280:
        top = 58
        h = 26
    else:
        top = 66
        h = 36
    # ★ 先把这两路的探头灯打开：固件 GetLightSensor 只在 Flag_ADS==0 时初始化一次，
    #   如果之前有程序把灯关了（SetLightSensorLed(p,0)），再读就是环境光常量，
    #   数值怎么移动车都不变 —— 这就是「扫的时候数值没有变化」的直接原因。
    for j in range(2):
        try:
            sensor.SetLightSensorLed(idx[j] + 1, 1)
        except:
            pass
    n = int(seconds * 20)
    if n < 8:
        n = 8
    buf = [[], []]
    for k in range(n):
        for j in range(2):
            v = 0
            try:
                v = sensor.GetLightSensor(idx[j] + 1)
            except:
                v = 0
            buf[j].append(v)
            nm = na
            if j == 1:
                nm = nb
            rcu.SetDisplayStringXY(8, top + j * h, nm + _ui_i(v, 8), _UI_C_TXT, 0x0000, 0)
        if sh >= 280:
            rcu.SetDisplayStringXY(8, sh - 64, "剩余 " + _ui_f1((n - k) / 20.0) + " 秒", _UI_C_DIM, 0x0000, 0)
            _ui_bar(sh - 44, (k + 1) * 100 // n, sh)
        rcu.SetWaitForTime(0.05)
    lo = [0, 0]
    hi = [0, 0]
    thr = [0, 0]
    okc = [0, 0]
    for j in range(2):
        buf[j].sort()
        lo[j], hi[j], thr[j], okc[j] = _site_calc(buf[j])
    good = [0, 0]
    for j in range(2):
        good[j] = _site_scan_one(lo[j], hi[j], okc[j])
    ok = 0
    code = 0
    why = ""
    if good[0] == 1 and good[1] == 1:
        if group == 0:
            # P2/P3 必须同量级：差太多归一化会被强的一路主导
            s0 = hi[0] - lo[0]
            s1 = hi[1] - lo[1]
            small = s0
            big = s1
            if s1 < s0:
                small = s1
                big = s0
            if small * 100 < big * _SITE_SPAN_REL:
                code = 3
                why = "黑白差 " + str(small) + " 对 " + str(big)
            else:
                ok = 1
        else:
            ok = 1
    else:
        j = 0
        if good[0] == 1:
            j = 1
        nm = na
        if j == 1:
            nm = nb
        if okc[j] == 0:
            code = 1
            why = nm + " 一直没压线"
        else:
            code = 2
            why = nm + " 只有 " + str(hi[j] - lo[j])
    return ok, code, why, lo, hi, thr, okc


def _site_scan_show(group, ok, code, why, lo, hi, thr, okc, sh):
    if group == 1:
        head = "扫描 P1 P4"
        na = "P1"
        nb = "P4"
    else:
        head = "扫描 P2 P3"
        na = "P2"
        nb = "P3"
    _ui_head(head)
    if ok == 1:
        rcu.SetDisplayStringXY(8, 34, _ui_pad(na + nb + " 扫描成功", 20), _UI_C_OK, 0x0000, 0)
        _site_beep(2)
    else:
        rcu.SetDisplayStringXY(8, 34, _ui_pad(na + nb + " 扫描失败", 20), _UI_C_BAD, 0x0000, 0)
        _site_beep(3)
    _ui_rule(58)
    if sh < 280:
        top = 60
        h = 28
        y_info = 172
        y_tip = 192
    else:
        top = 68
        h = 44
        y_info = 226
        y_tip = 250
    for j in range(2):
        nm = na
        if j == 1:
            nm = nb
        if okc[j] == 0:
            line = nm + "  没扫到线"
            c = _UI_C_BAD
        else:
            # 标明白值 / 黑值，不用再猜哪个是线：
            #   两款光电都是「越白读数越大」，所以大的一定是白底、小的一定是黑线。
            #   黑线地图 -> 压线看「黑」那个数；白线地图 -> 压线看「白」那个数。
            line = nm + "  白" + str(hi[j]) + " 黑" + str(lo[j]) + " (" + str(thr[j]) + ")"
            c = _UI_C_TXT
            if _site_scan_one(lo[j], hi[j], okc[j]) == 0:
                c = _UI_C_BAD
        rcu.SetDisplayStringXY(8, top + j * h, _ui_pad(line, 24), c, 0x0000, 0)
    if ok == 1:
        rcu.SetDisplayStringXY(8, y_info, "黑白差 " + str(hi[0] - lo[0]) + " / " + str(hi[1] - lo[1]), _UI_C_DIM, 0x0000, 0)
        rcu.SetDisplayStringXY(8, y_tip, _site_done_tip(group), _UI_C_OK, 0x0000, 0)
    else:
        rcu.SetDisplayStringXY(8, y_info, _ui_pad(why, 20), _UI_C_BAD, 0x0000, 0)
        rcu.SetDisplayStringXY(8, y_tip, _site_scan_advice(group, code), _UI_C_HI, 0x0000, 0)


def site_scan(group, seconds, hold, sh):
    # 只扫一组：成功就只写这一组的黑白差和阈值，另一组原样保留。
    # 这样 P2P3 用同款、P1P4 用另一款也能各自标定，互不覆盖。
    if sh < 280:
        sh = 240
    else:
        sh = 320
    if seconds < 2:
        seconds = 2
    if seconds > 30:
        seconds = 30
    ok, code, why, lo, hi, thr, okc = _site_scan_run(group, seconds, sh)
    if ok == 1:
        _SITE_DONE[group] = 1        # 先标「已学」，结果页才知道还差哪组
    _site_scan_show(group, ok, code, why, lo, hi, thr, okc, sh)
    if ok == 1:
        idx = _site_scan_idx(group)
        for j in range(2):
            i = idx[j]
            span = hi[j] - lo[j]
            if span < 0:
                span = -span
            if span > _SITE_SPAN_MAX:
                span = _SITE_SPAN_MAX
            # ★ 还要保证「中点 ± 黑白差/2」不越出量程：
            #   PID巡线 读回去是 压线值 = 中点 - span/2、底色值 = 中点 + span/2，
            #   任一端越界它会把这一路整条判成「数据不自洽」直接丢掉，
            #   4 光电就悄悄退回二值了（不报错，只是归一化没了）。
            #   两头都饱和的探头最容易踩到：黑读 0、白读 4095 -> 中点≈2044、
            #   span=4095 -> 压线值 = -3 < 0 -> 整路被丢。
            lim = thr[j]
            if 4095 - thr[j] < lim:
                lim = 4095 - thr[j]
            if lim < 0:
                lim = 0
            if span > lim * 2:
                span = lim * 2
            rcu.SetData(_SITE_SPAN_BASE + i, span)
            try:
                sensor.SetLightSensorThreshold(i + 1, thr[j])
            except:
                pass
    if hold == 1:
        _ui_foot("点屏幕继续", sh)
        _site_hold()
    return ok


# ---------------- 场地学习面板：按 E007 自动出两个按钮 ----------------
#   E007 = 7    -> 循迹卡：按钮「扫描 CH3 4 5」/「扫描 CH1 2 6 7」
#   E007 = 其它 -> 4 光电：按钮「扫描 P2 P3」/「扫描 P1 P4」
#   点按钮 -> 只扫这一组（另一组原样保留）-> 出结果 -> 点屏幕回菜单；左键退出。
#
#   为什么分两组扫：
#     P2/P3（CH3/4/5）是巡线误差的来源，两路必须灵敏度一致，
#       差太多时归一化会被强的那一路单向主导，车一直朝一边转（混用两款光电就是这样）。
#     P1/P4（CH1/2/6/7）只做路口判断，走的是二值 + 各自阈值，混用不同款也完全没关系。
#   一次扫全部会被最弱的那一路把总分拉下来，怎么学都「不合格」；分组就各自算各自的。

def _site_trace_chs(group):
    # group 0 = 中间三路（误差来源），1 = 外侧四路（路口判断）
    if group == 1:
        return [1, 2, 6, 7]
    return [3, 4, 5]


def _site_btn_geo(sh):
    # 两个按钮的 y 和高度。画按钮和判定点击共用这一套，改坐标两边一起变
    if sh < 280:
        return 56, 116, 52
    return 62, 146, 70


def _site_tap():
    # 等一次点击，返回 (x, y)；按左键返回 (-1, -1)
    # 必须等手指抬起来再返回，否则一次长按会被菜单连续判成好几次点击
    while True:
        if rcu.GetLeftButton():
            return -1, -1
        x, y = _ui_touch()
        if x > 0:
            return x, y
        rcu.SetWaitForTime(0.05)


def _site_menu_hit(x, y, sh):
    y1, y2, h = _site_btn_geo(sh)
    if y1 <= y <= y1 + h:
        return 0
    if y2 <= y <= y2 + h:
        return 1
    return -1


def _site_menu_draw(mode, seconds, sh, sw):
    if mode == 7:
        _ui_head("场地学习 · 循迹卡")
        a1 = "扫描 CH3 4 5"
        a2 = "中间三路 误差来源"
        b1 = "扫描 CH1 2 6 7"
        b2 = "外侧四路 路口判断"
    else:
        _ui_head("场地学习 · 4 光电")
        a1 = "扫描 P2 P3"
        a2 = "误差来源 要求同款"
        b1 = "扫描 P1 P4"
        b2 = "外侧两路 路口判断"
    # 扫过的那一组在副标题后面标「已学」，一眼看出还差哪组
    if _SITE_DONE[0] == 1:
        a2 = a2 + " 已学"
    if _SITE_DONE[1] == 1:
        b2 = b2 + " 已学"
    y1, y2, h = _site_btn_geo(sh)
    m = 12
    w = sw - m * 2
    _ui_btn(m, y1, w, h, _UI_C_TITLE)
    _ui_btn(m, y2, w, h, _UI_C_TITLE)
    _ui_ctext(m, y1 + 8, w, a1, _UI_C_TXT)
    _ui_ctext(m, y1 + h - 24, w, a2, _UI_C_DIM)
    _ui_ctext(m, y2 + 8, w, b1, _UI_C_TXT)
    _ui_ctext(m, y2 + h - 24, w, b2, _UI_C_DIM)
    # ---- 用法提示：写在按钮下面，不然很多人扫完一组就以为学完了 ----
    if sh < 280:
        yh = 174
        dyh = 18
    else:
        yh = 226
        dyh = 22
    rcu.SetDisplayStringXY(8, yh, "先扫上面一组 再扫下面一组", _UI_C_DIM, 0x0000, 0)
    if sh >= 280:
        rcu.SetDisplayStringXY(8, yh + dyh, "两组都成功 重跑就不用再学", _UI_C_OK, 0x0000, 0)
        if _site_has_tune() == 1:
            rcu.SetDisplayStringXY(8, yh + dyh * 2, "左键退出 下一块自动整定", _UI_C_HI, 0x0000, 0)
    else:
        if _site_has_tune() == 1:
            rcu.SetDisplayStringXY(8, yh + dyh, "左键退出 下一块自动整定", _UI_C_HI, 0x0000, 0)
    _ui_foot("E007=" + str(rcu.GetData(7)) + " · 每组 " + str(seconds) + " 秒", sh)


def _site_trace_scan(group, seconds, sh):
    # 循迹卡的单组扫描：只采这一组的通道，算阈值写回卡片
    chs = _site_trace_chs(group)
    nc = len(chs)
    if group == 1:
        head = "扫描 CH1 2 6 7"
        tip = "车往左偏一趟 再往右偏"
    else:
        head = "扫描 CH3 4 5"
        tip = "车压线上 慢慢左右移动"
    _ui_head(head)
    rcu.SetDisplayStringXY(8, 34, tip, _UI_C_HI, 0x0000, 0)
    if sh < 280:
        top = 58
        hh = 24
    else:
        top = 66
        hh = 36
    n = int(seconds * 20)
    if n < 8:
        n = 8
    buf = []
    for j in range(nc):
        buf.append([])
    for k in range(n):
        for j in range(nc):
            # 模拟值寄存器 = 20 + 通道（和官方 GetTraceV2I2C 块一致）
            v = trace.GetTraceV2I2C(_SITE_TRACE_PORT, 20 + chs[j])
            buf[j].append(v)
            rcu.SetDisplayStringXY(8, top + j * hh, "CH" + str(chs[j]) + _ui_i(v, 6), _UI_C_TXT, 0x0000, 0)
        if sh >= 280:
            rcu.SetDisplayStringXY(8, sh - 64, "剩余 " + _ui_f1((n - k) / 20.0) + " 秒", _UI_C_DIM, 0x0000, 0)
            _ui_bar(sh - 44, (k + 1) * 100 // n, sh)
        rcu.SetWaitForTime(0.05)
    lo = []
    hi = []
    thr = []
    okc = []
    for j in range(nc):
        buf[j].sort()
        a, b, c, d = _site_calc(buf[j])
        lo.append(a)
        hi.append(b)
        thr.append(c)
        okc.append(d)
    # 判定：每一路都要扫到黑白两侧、黑白差够大（一组里有一路不合格就整组失败）
    ok = 1
    code = 0
    why = ""
    span_min = 0
    for j in range(nc):
        sp = hi[j] - lo[j]
        if j == 0 or sp < span_min:
            span_min = sp
        if okc[j] != 1:
            ok = 0
            if code == 0:
                code = 1
                why = "CH" + str(chs[j]) + " 一直没压线"
        elif sp < _site_trace_min(hi[j]):
            ok = 0
            if code == 0:
                code = 2
                why = "CH" + str(chs[j]) + " 只有 " + str(sp)
    if ok == 1:
        for j in range(nc):
            try:
                trace.SetTraceV2Threshold(_SITE_TRACE_PORT, chs[j], thr[j])
            except:
                pass
        _SITE_DONE[group] = 1        # 先标「已学」，结果页才知道还差哪组
    _site_trace_show(group, chs, ok, code, why, lo, hi, thr, okc, span_min, sh)
    return ok


def _site_trace_show(group, chs, ok, code, why, lo, hi, thr, okc, span_min, sh):
    nc = len(chs)
    if group == 1:
        head = "扫描 CH1 2 6 7"
    else:
        head = "扫描 CH3 4 5"
    _ui_head(head)
    if ok == 1:
        rcu.SetDisplayStringXY(8, 34, _ui_pad("扫描成功 已记住", 20), _UI_C_OK, 0x0000, 0)
        _site_beep(2)
    else:
        rcu.SetDisplayStringXY(8, 34, _ui_pad("扫描失败", 20), _UI_C_BAD, 0x0000, 0)
        _site_beep(3)
    _ui_rule(58)
    if sh < 280:
        top = 62
        hh = 26
        y_info = 174
        y_tip = 194
    else:
        top = 70
        hh = 38
        y_info = 232
        y_tip = 256
    for j in range(nc):
        sp = hi[j] - lo[j]
        if okc[j] != 1:
            line = "CH" + str(chs[j]) + "  没扫到线"
            c = _UI_C_BAD
        else:
            line = "CH" + str(chs[j]) + "  阈" + str(thr[j]) + "  差" + str(sp)
            c = _UI_C_TXT
            if sp < _site_trace_min(hi[j]):
                c = _UI_C_BAD
        rcu.SetDisplayStringXY(8, top + j * hh, _ui_pad(line, 22), c, 0x0000, 0)
    if ok == 1:
        rcu.SetDisplayStringXY(8, y_info, "最小黑白差 " + str(span_min), _UI_C_DIM, 0x0000, 0)
        rcu.SetDisplayStringXY(8, y_tip, _site_done_tip(group), _UI_C_OK, 0x0000, 0)
    else:
        rcu.SetDisplayStringXY(8, y_info, _ui_pad(why, 20), _UI_C_BAD, 0x0000, 0)
        rcu.SetDisplayStringXY(8, y_tip, _site_scan_advice(group, code), _UI_C_HI, 0x0000, 0)


def site_panel(seconds, sh):
    # 「场地学习」积木的入口：按 E007 出按钮，点哪个扫哪一组
    #   一次只扫一组，另一组的数据原样保留，所以 P2P3 用同款、P1P4 用另一款也能各自标定
    if sh < 280:
        sh = 240
        sw = 320
    else:
        sh = 320
        sw = 240
    if seconds < 2:
        seconds = 2
    if seconds > 30:
        seconds = 30
    seconds = int(seconds)
    mode = _site_mode(0)
    while True:
        _site_menu_draw(mode, seconds, sh, sw)
        x, y = _site_tap()
        if x < 0:
            _ui_head("场地学习")
            rcu.SetDisplayStringXY(8, 40, "已退出 数据已保存", _UI_C_DIM, 0x0000, 0)
            return
        g = _site_menu_hit(x, y, sh)
        if g < 0:
            continue
        if mode == 7:
            _site_trace_scan(g, seconds, sh)
        else:
            site_scan(g, seconds, 0, sh)
        _ui_foot("点屏幕回菜单 · 左键退出", sh)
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
_TUNE_BASE     = 50       # 整定时的默认基础速度（积木上的「速度」参数会覆盖它）
_TUNE_CONTRAST = 300      # 循迹卡模拟值极差门槛（12 位量程 0~4095）
_TUNE_CONTRAST8 = 30      # 循迹卡模拟值极差门槛（8 位量程 0~255：固件返回 unsigned char）
_TUNE_ON       = 50       # 黑度门槛（和 PID巡线 一致）
_TUNE_TICK_HZ  = 200      # 兜底控制频率（拍/秒）；实际频率开机时实测，见 _tune_hz()
_TUNE_MIN_A    = 8.0      # 幅值小于这个 -> 车根本没摆起来，失败
_TUNE_MAX_A    = 98.0     # |误差| 连续超这个 -> 快脱线了，中止
_TUNE_BIG_N    = 25       # 要连续这么多拍才算「真脱线」（4 光电摆到边缘会瞬时擦一下 98）
_TUNE_LOST     = 40       # 连续这么多拍读不到线 -> 失败
_TUNE_LOST_REV = 4        # 连续这么多拍读不到线 -> 先反打方向找回来（不是直接判失败）
_TUNE_NOSEE_N  = 400      # 4 光电连续这么多拍误差都在滞环内且从没见过线 -> 没扫到线，提前中止
_TUNE_HYST     = 5.0      # 继电器滞环宽度（误差量纲 ±100）。太小会停在平衡点
_TUNE_PEAK_PCT = 85       # 半周期幅值取 85 分位，不用最大值（抗单拍饱和尖峰）
_TUNE_VREF     = 80.0     # 电压补偿基准（和 PID巡线 的 PID_VOLT_REF 一致）
_TUNE_MIN_AMP  = 12.0     # 电压补偿后振幅小于这个 -> 摆不起来，直接说清楚原因
_TUNE_MIN_SPAN = 200      # 4 光电：这一路的黑白差小于这个就当没学过（混用的弱路常在这附近）
_TUNE_SPAN_REL = 45       # 4 光电：某路黑白差不到两路中位数的 45% -> 数据不可信
_TUNE_SPAN_BASE = 11      # 黑白差存在哪：P1~P4 -> E011~E014（必须和场地学习、PID巡线一致）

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
_TUNE_T0      = -1        # 整定循环开始时的 ticks_ms（-1 = 没时钟）
_TUNE_SECS    = 6.0       # 本次「最长秒数」
_TUNE_ELAPSED = -1.0      # 本次实际用时（秒，-1 = 没时钟）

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
_TUNE_DIAG    = ""        # 失败时的诊断信息（E007 / E011~E014 实际值）
_TUNE_ST      = 0         # 最近一次判卡结果（1 有卡 / 2 没卡 / 0 未知），失败时显示
_TUNE_LO      = 0         # 最近一拍 7 路模拟值最小值，失败时显示
_TUNE_HI      = 0         # 最近一拍 7 路模拟值最大值，失败时显示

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
    # 第 i 路有没有可用的场地学习数据：黑白差 + 中点 + 两端都在量程内
    span = rcu.GetData(_TUNE_SPAN_BASE + i - 1)
    if span < _TUNE_MIN_SPAN or span > 4095:
        return False
    mid = 0
    try:
        mid = sensor.GetLightSensorThreshold(i)
    except:
        return False
    if mid <= 0 or mid > 4095:
        return False
    half = span // 2
    # 黑白两端都必须落在 0~4095。
    # 混用不同款光电、或者换了安装高度之后，旧的示教值会算出一个越界的「底色」，
    # 那套数据已经跟当前传感器对不上了 —— 用它归一化会得到恒定偏差。
    if mid - half < 0 or mid + half > 4095:
        return False
    return True


def _tune_cz_rel_ok():
    # P2 / P3 的黑白差是否处在同一量级。
    #   混用 BE-1146（灵敏度低）和 BE-1158（改进版）时，两路能差 3~5 倍：
    #   弱的那一路归一化后动态范围被压得很窄（只在 0.4~0.6 之间变化），
    #   误差就被强的那一路单向主导，车一直朝一个方向转 —— 看起来就像扫不到线。
    s2 = rcu.GetData(_TUNE_SPAN_BASE + 1)
    s3 = rcu.GetData(_TUNE_SPAN_BASE + 2)
    if s2 < _TUNE_MIN_SPAN or s3 < _TUNE_MIN_SPAN:
        return False
    lo = s2
    if s3 < lo:
        lo = s3
    hi = s2
    if s3 > hi:
        hi = s3
    return lo * 100 >= hi * _TUNE_SPAN_REL


def _tune_has_cz():
    # 误差只由 P2 / P3 两路算出来，这两路有数据、自洽、量级一致才算「能用」。
    # P1 / P4 是给路口判断用的，缺了不影响整定。
    return _tune_cz_ok(2) and _tune_cz_ok(3) and _tune_cz_rel_ok()


def _tune_cz_why():
    # 4 光电数据不能用时，说清楚是哪一种，别一律甩「没有场地学习数据」
    if _tune_cz_ok(2) and _tune_cz_ok(3):
        return "P2P3黑白差差太多"
    return "没有场地学习数据"


def _tune_trace_state():
    # 读 7 路模拟值判断循迹卡在不在：
    #   1 = 卡在读（有数据）
    #   2 = 没插卡（I2C 无应答，读回 0xFF = 255）
    #   0 = 未知（全 0 / 超量程 / 读失败）
    #   ★ 模拟值只有 8 位（0~255）时，白底/全白本来就是 7 路全 255，
    #     不能直接当「没插卡」—— 以前 4 光电车没插卡全 255 会被误判成循迹卡，
    #     现在 8 位卡放在白底上全 255 又会被误判成没插卡（找不到循迹卡）。
    #     用命令 9 的 7 位状态位图区分：卡在 -> 0~127；没插卡 -> 0xFF=255。
    global _TUNE_ST
    try:
        s = 0
        all255 = 1
        for i in range(1, 8):
            # 模拟值寄存器 = 20 + 通道；传 1~7 是无效寄存器，读回 0 会误判「没插卡」
            v = trace.GetTraceV2I2C(_TUNE_PORT, 20 + i)
            if v < 0 or v > 4095:
                _TUNE_ST = 0
                return 0
            if v != 255:
                all255 = 0
            s = s + v
        if s == 0:
            _TUNE_ST = 0
            return 0
        if all255 == 1:
            try:
                b = trace.GetTraceV2I2C(_TUNE_PORT, 9)
                if b >= 0 and b <= 127:
                    _TUNE_ST = 1
                    return 1
            except:
                pass
            _TUNE_ST = 2
            return 2
        _TUNE_ST = 1
        return 1
    except:
        _TUNE_ST = 0
        return 0


def _tune_has_trace():
    return _tune_trace_state() == 1


def _tune_detect():
    # 判断这次用的是哪种阵列，结果缓存进 _TUNE_MODE。
    #   E007 = 7 -> 循迹卡，E007 = 4 -> 4 光电
    #   E007 没记录（0）-> 看实测数据兜底
    global _TUNE_MODE
    m = rcu.GetData(7)
    st = _tune_trace_state()
    if m == 7:
        # E007 写了循迹卡：只有 I2C 明确全读回 255（没插卡/没插好）才改按 4 光电
        if st == 2:
            _TUNE_MODE = 0
        elif st == 1:
            _TUNE_MODE = 1
        elif _tune_has_cz():
            _TUNE_MODE = 0
        else:
            _TUNE_MODE = 1
    elif m == 4:
        # E007 明确写了 4 光电：照它走（不拿 I2C 读数去推翻）
        _TUNE_MODE = 0
    elif _tune_has_trace():
        # 先判卡：能实时读到 7 路有效模拟值是「硬证据」。
        _TUNE_MODE = 1
    else:
        _TUNE_MODE = 0
    return _TUNE_MODE


def _tune_trace_on():
    if _TUNE_MODE < 0:
        _tune_detect()
    return _TUNE_MODE == 1


def _tune_diag():
    # 失败时把「卡里到底存了什么」摊出来，省得只能猜。
    # 屏幕只有 240 宽，一行放不下 4 路 + E007，所以 4 光电只报 P2/P3
    # （这两路才是误差来源），P1/P4 只影响路口判断，不影响整定。
    m = rcu.GetData(7)
    if _tune_trace_on():
        return "E7=" + str(m) + " st" + str(_TUNE_ST) + " " + str(int(_TUNE_LO)) + "-" + str(int(_TUNE_HI))
    s = "P2 " + str(rcu.GetData(_TUNE_SPAN_BASE + 1)) + "  P3 " + str(rcu.GetData(_TUNE_SPAN_BASE + 2))
    return s + "  E007=" + str(m)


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
    global _TUNE_LO, _TUNE_HI
    lo = 4095
    hi = 0
    raw = [0, 0, 0, 0, 0, 0, 0, 0]
    for i in range(1, 8):
        # ★ 必须 20+通道：读成 0 的话 span 恒为 0，会被判成「永久脱线」，
        #   继电器法整定的误差就一直是满偏 —— 车只会朝一个方向转圈
        v = trace.GetTraceV2I2C(_TUNE_PORT, 20 + i)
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
    _TUNE_LO = lo
    _TUNE_HI = hi
    # 量程自适应：固件 GetTraceV2I2C 返回 unsigned char，卡片模拟值可能只有
    # 8 位（0~255）—— 这时极差永远到不了 300，旧代码会一直判「读不到线」。
    if hi > 255:
        cmin = _TUNE_CONTRAST
    else:
        cmin = _TUNE_CONTRAST8
    if span < cmin:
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
    # 4 光电：从 E011~E014（黑白差）+ 阈值（中点）还原压线光值
    # ★ 先把探头灯打开：固件 GetLightSensor 只在 Flag_ADS==0 时初始化一次，
    #   之前被 SetLightSensorLed(p,0) 关过灯的话，再读就是环境光常量。
    for i in range(1, 5):
        try:
            sensor.SetLightSensorLed(i, 1)
        except:
            pass
    for i in range(1, 5):
        if not _tune_cz_ok(i):
            _TUNE_CZ_V[i - 1] = -1.0
            continue
        span = rcu.GetData(_TUNE_SPAN_BASE + i - 1)
        mid = 0
        try:
            mid = sensor.GetLightSensorThreshold(i)
        except:
            _TUNE_CZ_V[i - 1] = -1.0
            continue
        half = span // 2
        if _TUNE_WHITE == 1:
            _TUNE_CZ_V[i - 1] = mid + half
            _TUNE_CZ_S[i - 1] = -float(span)
        else:
            _TUNE_CZ_V[i - 1] = mid - half
            _TUNE_CZ_S[i - 1] = float(span)
    # P2 / P3 才是误差来源，缺了这两路就没法归一化（P1 / P4 只管路口）
    if _TUNE_CZ_V[1] < 0.0 or _TUNE_CZ_V[2] < 0.0:
        return False
    # 两路黑白差差太多（混用不同款光电 / 一路装得太高）就不做整定：
    # 用这种数据归一化，误差会被强的那一路单向主导，车只会朝一边转
    return _tune_cz_rel_ok()


def _tune_on_line(i):
    # 这一路是否压线：用控制器里的阈值（场地学习是逐路写的，混用不同款也不受影响）
    #   黑线：光值低于阈值 = 压线；白线：高于阈值 = 压线
    mid = 0
    try:
        mid = sensor.GetLightSensorThreshold(i)
    except:
        mid = 0
    if mid <= 0 or mid > 4095:
        # 阈值没写过：退回官方数字量（它也是按逐路阈值判的）
        try:
            d = sensor.GetLightSensorData(i)
        except:
            return False
        if _TUNE_WHITE == 1:
            return d == 1
        return d == 0
    try:
        v = sensor.GetLightSensor(i)
    except:
        return False
    if _TUNE_WHITE == 1:
        return v >= mid
    return v < mid


def _tune_cz_norm(i):
    # 归一化：压线 ≈ 0，离线上 ≈ 1（黑白线通用）
    if _TUNE_CZ_V[i - 1] < 0.0:
        return None
    n = (sensor.GetLightSensor(i) - _TUNE_CZ_V[i - 1]) / _TUNE_CZ_S[i - 1]
    # 限幅：混用不同款光电时真实黑白差可能远大于示教值，
    # 归一化会冲到 10 以上 -> 误差恒定巨大 -> 满舵 -> 车一直转圈
    if n < -0.5:
        return -0.5
    if n > 2.0:
        return 2.0
    return n


def _tune_err_cz():
    n2 = _tune_cz_norm(2)
    n3 = _tune_cz_norm(3)
    if n2 is not None and n3 is not None:
        return ((n3 - n2) * 100.0, True)
    # 没有可用的示教数据：不再退回「原始光值差」。
    # 混用两款光电时白底读数本身就能差 2000 以上，那个差值是恒定偏差，
    # 跟线在哪无关 -> 车一直朝一个方向转。
    # 改用二值差（每路用自己控制器里的阈值），方向永远是对的，量纲也是 ±100。
    a = 0
    if _tune_on_line(2):
        a = a + 1
    if _tune_on_line(3):
        a = a - 1
    return (a * 100.0, True)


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
    #   b 基础速度、a 差速振幅，实际两轮 = b+a / b-a（都钳在 0~100）。
    #   ★ 两条硬约束：
    #       外轮 b+a <= 100
    #       内轮 b-a >= 8（内轮始终朝前转；内轮反转车是原地扭不是左右摆）
    #     合起来 a <= (100-8)/2 = 46 —— 所以振幅最大只有 46，写 80 也发不出去。
    #   ★ 先保振幅、再给基础速度让位：以前把基础速度顶到 92，振幅只剩 8，
    #     高速度 + 低电压时直接判「摆不起来」，用户写的振幅等于被吃掉了。
    #     现在振幅按电压补偿后最多 46，基础速度按 [a+8, 100-a] 钳进去，
    #     两者都发得出去，Ku 也是按真实振幅算的。
    v = rcu.GetInVotage()
    vk = 1.0
    if v > 0:
        vk = _TUNE_VREF / v
    a = amp * vk
    if a > 46.0:
        a = 46.0
    if a < 0.0:
        a = 0.0
    b = base * vk
    bmin = a + 8.0
    bmax = 100.0 - a
    if b > bmax:
        b = bmax
    if b < bmin:
        b = bmin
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
            # 主循环每拍还要写两次电机；只量读传感器会把 4 光电的循环速度高估，
            # 「最长 6 秒」实际跑成十几秒
            motor.SetMotor(1, 0)
            motor.SetMotor(2, 0)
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
    global _TUNE_T0, _TUNE_SECS, _TUNE_ELAPSED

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
            _TUNE_WHY = _tune_cz_why()
            _TUNE_DIAG = _tune_diag()
            return False

    # ---- 先按电压补偿把速度 / 振幅缩放好，再保证峰值不撞 100 ----
    # 原来是把 (base ± amp) 直接乘 vk 再 clamp：电池一掉压 vk 就上到 1.3，
    #   base=80 amp=32 vk=1.33 -> (149, 64) -> clamp 成 (100, 64)
    # 实际差速只剩 18，Ku 却按名义 32 算 -> Kp 高估 78%，填进去车必抖。
    # 现在用缩放后的真实值算，Ku 才对应真正发出去的方波。
    b_eff, a_eff, v, vk = _tune_plan(base, amp)
    if a_eff < _TUNE_MIN_AMP:
        _TUNE_WHY = "振幅太小 摆不起来"
        _TUNE_DIAG = "振幅 " + _ui_f1(a_eff) + " 太小 至少 " + str(int(_TUNE_MIN_AMP))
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

    # 墙钟起点：有 ticks_ms 就按真实秒数封顶。
    #   _tune_hz 只量了「读传感器 + 写电机」，还没算显示和判断，4 光电时仍会
    #   高估循环速度；固件慢的时候「最长 6 秒」可能跑成十几秒。
    #   有墙钟时 max_tick 只当安全上限，真正按秒数停。
    _TUNE_T0 = -1
    _TUNE_SECS = tmax
    _TUNE_ELAPSED = -1.0
    if _TUNE_HAS_TIME == 1:
        try:
            _TUNE_T0 = _tune_time.ticks_ms()
        except:
            _TUNE_T0 = -1
    if _TUNE_T0 >= 0:
        lim = int(tmax * 500.0) + 200
        if max_tick < lim:
            max_tick = lim

    # 切到进度页（把准备页的倒计时盖掉）
    try:
        _ui_head("自动整定 PID")
        _tune_prog(0, max_tick, 0, sh)
    except:
        pass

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
    quiet_n = 0
    tick = 0
    t_next = 200
    bad = ""
    # 误差落在正 / 负半边的拍数。线色选反时误差符号整体翻转 -> 输出变成正反馈
    #   -> 车只会朝一边跑，误差从头到尾同号，永远等不到换向。
    #   用这两个计数把「线色反了」和「参数不合适」区分开：
    #   前者给「加长最长时间」的建议是永远修不好的，必须直接点出来。
    pos_n = 0
    neg_n = 0

    while tick < max_tick:
        tick = tick + 1

        # 左键 = 紧急停止。车要撞墙、线缠住轮子的时候得能立刻停，
        # 不能只有拔电池一个办法。
        if tick % 20 == 0:
            try:
                if rcu.GetLeftButton():
                    bad = "手动停止"
                    break
            except:
                pass
            # 墙钟封顶：到了「最长秒数」不管跑到第几拍都停
            if _TUNE_T0 >= 0:
                try:
                    if _tune_time.ticks_diff(_tune_time.ticks_ms(), _TUNE_T0) >= tmax * 1000.0:
                        break
                except:
                    _TUNE_T0 = -1

        try:
            err, got = _tune_err()
        except:
            bad = "读传感器出错"
            break

        # 每 200 拍（约 1~1.5 秒）刷一次进度：太频繁会拖慢那一拍，
        # 让测出来的周期带上周期性偏差。
        if tick >= t_next:
            try:
                _tune_prog(tick, max_tick, len(periods), sh)
            except:
                pass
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
        # 只统计超出滞环的拍，避开零附近的抖动
        if err > _TUNE_HYST:
            pos_n = pos_n + 1
        elif err < -_TUNE_HYST:
            neg_n = neg_n + 1

        # 从没读到过线（|误差| 一直在滞环内）：
        #   4 光电两路都压在底色上时 n2 = n3 = 1 -> 误差恒为 0；两路都压线时
        #   n2 = n3 = 0 -> 误差也恒为 0。误差恒 0 时继电器保持初始方向不动，
        #   车就恒定差速原地绕圈，永远碰不到线 —— 用户看到的就是「没报错、一直转圈」。
        #   以前要等满「最长秒数」才报「幅值太小 车没摆起来」，跟实际原因对不上。
        #   这里提前中止，直接说「没扫到线」并把 P2/P3 实测光值摊出来。
        if a <= _TUNE_HYST:
            quiet_n = quiet_n + 1
        else:
            quiet_n = 0
        if not _tune_trace_on() and quiet_n >= _TUNE_NOSEE_N and pos_n + neg_n == 0:
            if _tune_on_line(2) and _tune_on_line(3):
                bad = "两路都压线"
            else:
                bad = "没扫到线"
            break
        # 「摆动太大 快脱线」只对循迹卡有意义：它的误差是 7 路重心，只有线滑到
        # 最外侧通道才会到 ±98~100。
        # ★ 4 光电不能套这个判据：它的误差 = (n3-n2)*100，只要线压在 P2/P3 其中一路
        #   上、另一路在底色上，误差就恒等于 ±100 —— 这是 4 光电左右摆动的正常状态，
        #   不是脱线。以前这里不区分阵列，4 光电一摆起来连续几十拍 |误差|=100，
        #   直接被判「摆动太大 快脱线」中止（4 光电整定永远用不了）。
        if _tune_trace_on():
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
    _TUNE_ELAPSED = -1.0
    if _TUNE_T0 >= 0:
        try:
            _TUNE_ELAPSED = _tune_time.ticks_diff(_tune_time.ticks_ms(), _TUNE_T0) / 1000.0
        except:
            _TUNE_ELAPSED = -1.0
    motor.SetMotor(1, 0)
    motor.SetMotor(2, 0)

    if bad != "":
        _TUNE_WHY = bad
        if bad == "读不到线":
            # 读不到线多半是阵列没插好，把端口和 E 区状态摊出来
            _TUNE_DIAG = _tune_diag()
        elif bad == "没扫到线" or bad == "两路都压线":
            _TUNE_DIAG = _tune_cz_raw()
        return False
    if len(periods) < 3:
        # ★ 先判「误差是不是一直同一边」。
        #   线色选反的时候误差符号整体翻转，输出变成正反馈：车一路朝外跑，
        #   误差从头到尾同号，一个周期都摆不出来。这种情况报「摆动没稳定 /
        #   加长最长时间」是彻底误导 —— 用户照着调永远修不好。
        #   正常摆动的车一定左右来回，两侧拍数大致相当（0.35 ~ 0.65）。
        side = pos_n + neg_n
        if side > 40:
            one = pos_n if pos_n > neg_n else neg_n
            if one * 100 > side * 90:
                # 文案长度按 240 宽屏算过：「原因 」占 40px，正文最多 12 个汉字
                _TUNE_WHY = "线色可能选反"
                _TUNE_DIAG = ("正" + str(pos_n) + "拍 负" + str(neg_n) +
                              "拍 没换向")
                return False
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
    if why == "振幅太小 摆不起来":
        return "加大振幅 或 提高速度"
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
    if why == "线色可能选反":
        return "查线色 或 对调P2P3"
    if why == "周期太短 是抖振不是振荡":
        return "降低速度 让摆幅变大"
    if why == "没扫到线":
        return "把车对准线 检查线色"
    if why == "两路都压线":
        return "线太宽 或 探头离太近"
    if why == "读传感器出错":
        return "检查光电接线 再试"
    if why == "运行出错":
        return "重试 或 检查接线"
    if why == "没有场地学习数据":
        return "先跑场地学习 再试"
    if why == "P2P3黑白差差太多":
        return "换同款光电 或 调高度"
    return "换一段直道 再试一次"


def _tune_used_s():
    # 本次实际用时：有墙钟用墙钟，没时钟才退回「拍数 / 实测频率」
    if _TUNE_ELAPSED >= 0.0:
        return _TUNE_ELAPSED
    hz = _TUNE_HZ
    if hz <= 0.0:
        hz = 200.0
    return _TUNE_TICKS / hz


def _tune_cz_raw():
    # 失败时把 P2/P3 当前原始光值摊出来：一眼能看出是车没对准线、
    # 探头没读到线（值不变）、还是两路都压在线上
    try:
        return "P2 " + str(int(sensor.GetLightSensor(2))) + "  P3 " + str(int(sensor.GetLightSensor(3)))
    except:
        return "P2 --  P3 --"


def _tune_prog(tick, mx, nper, sh):
    # 运行中的进度页：每 200 拍刷一次，避免拖慢控制循环
    # 有 ticks_ms 就按真实经过的秒数显示 / 算进度条（和墙钟封顶同一套），
    # 没时钟才退回「拍数 / 实测频率」
    hz = _TUNE_HZ
    if hz <= 0.0:
        hz = 200.0
    used = -1.0
    if _TUNE_T0 >= 0:
        try:
            used = _tune_time.ticks_diff(_tune_time.ticks_ms(), _TUNE_T0) / 1000.0
        except:
            used = -1.0
    if used >= 0.0 and _TUNE_SECS > 0.0:
        pct = int(used * 100.0 / _TUNE_SECS)
        sec_s = _ui_f1(used) + " / " + _ui_f1(_TUNE_SECS)
    else:
        pct = tick * 100 // mx
        sec_s = _ui_f1(tick / hz) + " / " + _ui_f1(mx / hz)
    if pct > 100:
        pct = 100
    if pct < 0:
        pct = 0
    rcu.SetDisplayStringXY(8, _tune_sy(44, sh), _ui_pad("整定中 已摆 " + str(nper) + " 个周期", 20), _UI_C_HI, 0x0000, 0)
    _ui_bar(_tune_sy(78, sh), pct, sh)
    rcu.SetDisplayStringXY(8, _tune_sy(98, sh), _ui_pad("已用 " + sec_s + " 秒", 20), _UI_C_DIM, 0x0000, 0)


def _tune_show(sh, hold):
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
        rcu.SetDisplayStringXY(8, _tune_sy(218, sh), "用时 " + _ui_f1(_tune_used_s()) + " 秒", _UI_C_DIM, 0x0000, 0)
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
            rcu.SetDisplayStringXY(8, _tune_sy(68, sh), "已摆 " + str(_TUNE_NPER) + " 个周期   用时 " + _ui_f1(_tune_used_s()) + " 秒", _UI_C_DIM, 0x0000, 0)
        _ui_rule(_tune_sy(96, sh))
        # 建议和原因合成一行：M6 上分两行会挤在一起
        rcu.SetDisplayStringXY(8, _tune_sy(112, sh), "建议 " + _tune_advice(_TUNE_WHY), _UI_C_HI, 0x0000, 0)
        _tune_beep(3)
    if hold == 1:
        _ui_foot("点屏幕继续", sh)
        _tune_hold()


def autotune_pid(spd, amp, tmax, line, sh, hold):
    # 积木入口。
    #   spd   = 整定时的基础速度（建议填比赛速度）
    #   amp   = 差速振幅
    #   tmax  = 最长秒数
    #   line  = 0 白线 / 1 黑线（全平台统一这个约定，内部 _TUNE_WHITE 仍是 1 = 白线）
    global _TUNE_WHITE, _TUNE_WHY, _TUNE_DIAG, _TUNE_OK, _TUNE_TICKS, _TUNE_NPER, _TUNE_ELAPSED
    if line == 1:
        _TUNE_WHITE = 0         # 黑线
    else:
        _TUNE_WHITE = 1         # 白线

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
            _TUNE_WHY = _tune_cz_why()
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
    amp_txt = str(int(a_use))
    if a_use < use_amp - 0.5:
        # 振幅被电压补偿 / 46 上限压小了：黄字提醒，免得用户以为程序没听他的参数。
        # 速度这里仍显示用户填的值 —— 电压补偿的目的就是让实际车速保持在那个值。
        c_speed = _UI_C_HI
        if use_amp > 46.5 and a_use > 45.5:
            amp_txt = amp_txt + " 上限"
    rcu.SetDisplayStringXY(8, _tune_sy(60, sh), "速度 " + str(int(spd)) + "    振幅 " + amp_txt, c_speed, 0x0000, 0)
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

    # 兜底：整定循环里万一有异常（传感器掉线、显示驱动报错等），
    # 不能让程序带着电机输出直接崩掉 —— 那样车会保持最后的速度一直转圈，
    # 屏幕上还停在进度页，看起来就是「没报错、一直转圈」。
    try:
        ok = _tune_loop(amp, tmax, spd, sh)
    except:
        try:
            motor.SetMotor(1, 0)
            motor.SetMotor(2, 0)
        except:
            pass
        _TUNE_OK = 0
        _TUNE_WHY = "运行出错"
        _TUNE_DIAG = ""
        _TUNE_TICKS = 0
        _TUNE_NPER = 0
        _TUNE_ELAPSED = -1.0
        ok = False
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
                    ScratchBlocks.Python.Import("motor");

                    const ports = String(
                        block.getFieldValue("menu_KmTtvwKsxqccPDNHoIPt") ||
                            "12345678"
                    );

                    // ---- 版式 ----
                    // 8 个端口按「P1 P2 / P3 P4 / P5 P6 / P7 P8」两列配对，
                    // 4 行正好铺满竖屏，不会像原来那样行距 70px 却只有 16px 字高。
                    // 只选了一部分端口时，对应的格子空着，位置仍然固定 ——
                    // 看习惯了就不用每次重新找 P几 在哪。
                    // 最下面单独一行是车体转角（隔一条线），和舵机分开看。
                    const isM6 =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6";
                    const SH = isM6 ? 240 : 320;
                    const COLS = [16, 136]; // 两列的左边界
                    const TOP = isM6 ? 40 : 52; // 第一行的 y
                    const DY = isM6 ? 42 : 58; // 行距
                    const Y_BODY_RULE = isM6 ? 184 : 250; // 车体行上方的分隔线
                    const Y_BODY = isM6 ? 190 : 256; // 车体行的 y

                    const draws = [];
                    for (let i = 1; i <= 8; i++) {
                        if (!ports.includes(String(i))) continue;
                        const x = COLS[(i - 1) % 2];
                        const y = TOP + Math.floor((i - 1) / 2) * DY;
                        draws.push(
                            `rcu.SetDisplayStringXY(${x}, ${y}, "P${i}" + _ui_svo(${i}), _UI_C_TXT, 0x0000, 0)`
                        );
                    }
                    if (draws.length === 0) draws.push("pass");

                    // 车体转角：正 = 右转，负 = 左转。左键清零后重新计。
                    draws.push(
                        `rcu.SetDisplayStringXY(16, ${Y_BODY}, "车体转角" + _ui_s1(_ui_body_deg()) + "°", _UI_C_HI, 0x0000, 0)`
                    );

                    // 左键：编码清零 -> 车体转角从 0 重新算
                    const reset = [
                        "motor.SetMotorCode(1)",
                        "motor.SetMotorCode(2)",
                    ];

                    const initLines = [];
                    // 只释放「选中的」端口：没选的端口上可能装着夹爪 / 机械臂，
                    // 跟着一起释放会当场掉下来。
                    // ★ 每条都走 _ui_svo_rel（内部 try），端口没接舵机也不会让界面挂掉。
                    for (let i = 1; i <= 8; i++) {
                        if (!ports.includes(String(i))) continue;
                        initLines.push(`_ui_svo_rel(${i})`);
                    }
                    // 标题栏 / 底栏 / 分隔线只画一次，跟着初始化走
                    initLines.push('_ui_head("角度")');
                    // 标题栏右侧把当前生效的三个配置地址摊出来（灰字）：
                    //   转出来角度不对时一眼能看出是 E005 电机类型 / E008 轮距 /
                    //   E017 轮径 哪个填错了，不用再猜。
                    initLines.push(
                        `rcu.SetDisplayStringXY(${screenW(SH) - 136}, 6, "E5=" + str(rcu.GetData(5)) + " E8=" + str(rcu.GetData(8)) + " D" + _ui_f1(_ui_geo()[0]), _UI_C_DIM, 0x0000, 0)`
                    );
                    initLines.push(
                        "rcu.SetLCDRectangle2(0, " +
                            Y_BODY_RULE +
                            ", " +
                            (screenW(SH) - 2) +
                            ", 1, 1, _UI_LINE)"
                    );
                    // 底栏提示要按「面板内 / 面板外」分开写：
                    //   面板外的独立显示是死循环，必须让用户知道怎么出去；
                    //   面板内没有循环，右键退出不适用（面板自己有退出方式）。
                    initLines.push(
                        '_ui_foot("' +
                            (inPanel()
                                ? "左键 角度清零"
                                : "左键 清零 · 右键 退出") +
                            '", ' +
                            SH +
                            ")"
                    );

                    const ind = (arr, n) =>
                        arr.map((l) => "    ".repeat(n) + l).join("\n");
                    const Py = ScratchBlocks.Python;

                    Py.functionNames_["界面工具"] = uiCore(screenW(SH));

                    if (inPanel()) {
                        // 面板内：定义「每帧刷新」函数（只画数值，不画标题），
                        // 并把初始化 + 注册语句交给任务体
                        const frameName = "_p_frame_deg_" + ports;
                        Py.functionNames_["面板-角度刷新-" + ports] =
                            "\ndef " +
                            frameName +
                            "():\n" +
                            "    if rcu.GetLeftButton():\n" +
                            ind(reset, 2) +
                            "\n" +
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
                    //   ★ 右键 = 退出。以前这个循环只有「左键清零」，没有任何出口，
                    //     进了「显示角度」就只能去控制器上强停程序 —— 调试时很别扭。
                    //     左键的「清零」保持不变（那是调车时最常用的动作），
                    //     退出另给一个键，两个功能互不抢占。
                    Py.functionNames_["显示角度"] =
                        "\ndef show_angles():\n" +
                        ind(initLines, 1) +
                        "\n    while True:\n" +
                        "        if rcu.GetRightButton():\n" +
                        "            return\n" +
                        "        if rcu.GetLeftButton():\n" +
                        ind(reset, 3) +
                        "\n" +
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

                    // ---- 巡线速度 ----
                    // 0 = 纯显示（和以前完全一样，连 DRIVE_CORE 都不注入）
                    // > 0 = 屏幕上多一个「开始巡线」按钮，点了就跑，点屏幕任意处停
                    let spd = "";
                    try {
                        spd = Py.valueToCode(block, "DRV_SPD", 16);
                    } catch (e) {
                        spd = "";
                    }
                    if (!spd) spd = "0";
                    const drive = spd !== "0" && spd !== "0.0";
                    // 面板里即使填了巡线速度也不出按钮（面板自己在轮询触摸，会打架），
                    // 所以版式按「有没有按钮」算，而不是按「是不是巡线速度」
                    const btn = drive && !inPanel();

                    // 线色只影响 4 光电的归一化方向（循迹卡重心法黑白通用）
                    //   lineVal 直接就是下拉的值：0 = 白线，1 = 黑线
                    const lineVal =
                        String(block.getFieldValue("DRV_COLOR") || "1") === "0"
                            ? "0"
                            : "1";

                    const isM6 =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6";
                    const SH = isM6 ? 240 : 320;
                    const SW = isM6 ? 320 : 240;
                    // 单列四行：标签左对齐、数值右对齐到同一列，
                    // 位数从 4 位变 1 位时数字不会左右跳（原来是四个角各一个，中间空一大片）。
                    // 有按钮时行距压紧，把底部让给按钮；纯显示没有按钮，行距放开铺满屏。
                    const TOP = btn ? (isM6 ? 36 : 40) : isM6 ? 42 : 60;
                    const DY = btn ? (isM6 ? 22 : 32) : isM6 ? 32 : 44;
                    const X_LAB = 12; // 标签左对齐
                    // 数值列：按屏宽取 62%，两种屏上的视觉位置才一致。
                    //   E6 240 宽 -> 149（和原来的 148 基本一样）
                    //   M6 320 宽 -> 198（原来写死 148，数字挤在左边、右边空一大片）
                    // 6 位数字 48px 宽，所以这一列到 X_VAL + 48 结束。
                    const X_VAL = Math.round(SW * 0.62);
                    const Y_RULE = btn ? (isM6 ? 124 : 168) : isM6 ? 168 : 224;
                    const Y_AVG = btn ? (isM6 ? 130 : 176) : isM6 ? 176 : 234;
                    // 按钮：横贯整屏，左右只留 6px（原来 12px），点击判定和绘制共用这一套坐标。
                    //   去掉「M1-M2 差值」那一行以后底部空出一行，按钮顺势加高
                    //   （E6 34 -> 46，M6 26 -> 36），手指按下去更稳。
                    const BTN_X = 6;
                    const BTN_W = SW - 12;
                    const BTN_Y = isM6 ? 160 : 218;
                    const BTN_H = isM6 ? 36 : 46;
                    const BTN_TY = BTN_Y + Math.floor((BTN_H - 16) / 2); // 文字垂直居中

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
                    // 脱线提示：写在标题栏右端。
                    //   原来是把「差值」那一行的标签变红，但差值这一行本身去掉了
                    //   （弯道上左右轮天然差得多，读不出「轮子有问题」，
                    //    而且测编码只看平均值，那一行纯占地方）。
                    //   现在改成标题栏右上角一个红字「脱线」，跑飞了一眼就能看见。
                    //   ★ 没脱线时要写 4 个空格把上次的字擦掉 —— 这块屏不会自动清旧字符。
                    const BADGE_X = SW - 40;
                    const lostLines = [
                        "if _DRV_LOST == 1:",
                        `    rcu.SetDisplayStringXY(${BADGE_X}, 6, "脱线", _UI_C_BAD, 0x0000, 0)`,
                        "else:",
                        `    rcu.SetDisplayStringXY(${BADGE_X}, 6, "    ", _UI_C_BAD, 0x0000, 0)`,
                    ];

                    // 底栏提示：右键 = 退出（两个版本都是死循环，必须留出口）。
                    //   带巡线时「点按钮巡线」由按钮上的文字自己说明，底栏不用重复。
                    const footTip = "左键清零 · 右键退出";

                    const initLines = reset.concat([
                        '_ui_head("马达编码")',
                        `_ui_foot("${footTip}", ` + SH + ")",
                        "rcu.SetLCDRectangle2(0, " +
                            Y_RULE +
                            ", " +
                            (SW - 2) +
                            ", 1, 1, _UI_LINE)",
                    ]);

                    Py.functionNames_["界面工具"] = uiCore(SW);

                    // ---- 按钮重绘：开始 / 停止 两种状态 ----
                    //   标题、底栏、分隔线、按钮一次画全 —— 因为 _ui_head 会清屏，
                    //   只画按钮的话底栏和分隔线会消失。
                    //   速度用 str(int(...)) 拼进去，这样积木上填的是变量时
                    //   屏幕上显示的也是实际数值，而不是变量名。
                    const btnFn = () => {
                        Py.functionNames_["马达编码-按钮"] =
                            "\ndef _mc_spd_txt(v):\n" +
                            "    try:\n" +
                            "        return str(int(v))\n" +
                            "    except:\n" +
                            '        return "--"\n' +
                            "\n" +
                            "\ndef _mc_say(s):\n" +
                            "    # 按钮文字写失败时的英文短串兜底（居中画在按钮中间）\n" +
                            "    try:\n" +
                            `        rcu.SetDisplayStringXY(${BTN_X} + (${BTN_W} - len(s) * 8) // 2, ${BTN_TY}, s, _UI_C_TXT, 0x0000, 0)\n` +
                            "    except:\n" +
                            "        pass\n" +
                            "\n" +
                            "\ndef _mc_err(e):\n" +
                            "    # 运行出错时把错误信息写在标题栏右侧（红字），拍屏就能看到原因\n" +
                            "    try:\n" +
                            '        rcu.SetDisplayStringXY(78, 6, ("ERR " + str(e))[:18], _UI_C_BAD, 0x0000, 0)\n' +
                            "    except:\n" +
                            "        pass\n" +
                            "\n" +
                            "\ndef _mc_btn(on, spd=0):\n" +
                            "    if on == 1:\n" +
                            '        _ui_head("马达编码 · 巡线中")\n' +
                            `        _ui_foot("左键 清零 · 点屏幕任意处停", ${SH})\n` +
                            "    else:\n" +
                            '        _ui_head("马达编码")\n' +
                            // 没取到「设置PID」的增益时把底栏换成提示：
                            //   拖了积木却因为扩展没装 / 版本太老没生效，
                            //   光看车走线是看不出来的（默认增益也能走），
                            //   写在屏幕上才知道该去补哪一步。
                            "        if _DRV_PID_OK == 1:\n" +
                            `            _ui_foot("${footTip}", ${SH})\n` +
                            "        else:\n" +
                            // 没取到「设置PID」增益时底栏换成提示，但「右键退出」必须留着 ——
                            //   否则这一版界面又变成一个没有出口的死循环。
                            `            _ui_foot("默认增益 · 右键退出", ${SH})\n` +
                            "    try:\n" +
                            `        rcu.SetLCDRectangle2(0, ${Y_RULE}, ${SW - 2}, 1, 1, _UI_LINE)\n` +
                            "    except:\n" +
                            "        pass\n" +
                            "    if on == 1:\n" +
                            `        _ui_btn(${BTN_X}, ${BTN_Y}, ${BTN_W}, ${BTN_H}, _UI_C_OK)\n` +
                            `        if _ui_ctext(${BTN_X}, ${BTN_TY}, ${BTN_W}, "点屏幕任意处 停止", _UI_C_TXT) == 0:\n` +
                            '            _mc_say("STOP")\n' +
                            "    else:\n" +
                            `        _ui_btn(${BTN_X}, ${BTN_Y}, ${BTN_W}, ${BTN_H}, _UI_C_HI)\n` +
                            `        if _ui_ctext(${BTN_X}, ${BTN_TY}, ${BTN_W}, "开始巡线 速度 " + _mc_spd_txt(spd), _UI_C_TXT) == 0:\n` +
                            '            _mc_say("GO " + _mc_spd_txt(spd))\n';
                    };

                    if (inPanel()) {
                        // 面板内：定义「每帧刷新」函数，初始化 + 注册交给任务体
                        // ★ 面板本身在轮询触摸，再加巡线会和任务格点击打架，
                        //   所以面板内忽略巡线速度，只做纯显示。
                        Py.functionNames_["面板-马达编码刷新"] =
                            "\ndef _p_frame_motor_code():\n" +
                            "    if rcu.GetLeftButton():\n" +
                            ind(reset, 2) +
                            "\n    _p_avg = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                            ind(draws.concat(avgDraw("_p_avg")), 1) +
                            "\n";

                        return (
                            initLines.map((l) => l + "\r\n").join("") +
                            "_p_live.append(_p_frame_motor_code)\r\n"
                        );
                    }

                    if (!drive) {
                        // 面板外：独立死循环显示
                        //   ★ 右键 = 退出（以前没有出口，只能去控制器强停程序）
                        Py.functionNames_["显示马达编码值"] =
                            "\ndef show_motor_code():\n" +
                            ind(initLines, 1) +
                            "\n    while True:\n" +
                            "        if rcu.GetRightButton():\n" +
                            "            return\n" +
                            "        if rcu.GetLeftButton():\n" +
                            ind(reset, 3) +
                            "\n        avg = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                            ind(draws.concat(avgDraw("avg")), 2) +
                            "\n        rcu.SetWaitForTime(0.1)\n";

                        return `show_motor_code()\r\n`;
                    }

                    // ---- 带巡线的版本 ----
                    // 触屏判定：开始只认按钮那一块，停止认屏幕任意位置。
                    //   为什么要分开：摆车时手容易误碰屏幕，开始必须点准；
                    //   车已经在跑，手忙脚乱的时候随便点哪都能停才安全。
                    // 抬手等待：不等待的话一次长按会被连续判成好几次点击。
                    btnFn();
                    ScratchBlocks.Python.Import("sensor");
                    ScratchBlocks.Python.Import("trace");
                    Py.functionNames_["巡线驱动"] = DRIVE_CORE;

                    // 巡线中每 3 拍刷一次数值，顺带刷标题栏右上角的脱线提示
                    // 缩进 4 层（16 空格）：必须落在 if _tick >= 3: 里面，
                    // 否则会变成每 0.02 秒重画 11 行字，界面卡、巡线拍也被拖慢
                    const frameDraw =
                        ind(draws.concat(avgDraw("avg")), 6) +
                        "\n" +
                        ind(lostLines, 6);

                    Py.functionNames_["显示马达编码值"] =
                        "\ndef show_motor_code():\n" +
                        // 带巡线时静态画面全交给 _mc_btn 画（它会清屏重绘），
                        // 这里只做一次编码清零，省一遍画了马上被盖掉的绘制
                        ind(reset, 1) +
                        "\n    try:\n" +
                        `        _drv_cfg(${lineVal})\n` +
                        "    except:\n" +
                        // 取增益 / 读阈值任何一步失败都不能让屏幕空白：
                        //   以前 _drv_cfg 抛异常直接退出，界面还没画就什么都没了
                        "        pass\n" +
                        "    try:\n" +
                        `        _mc_btn(0, ${spd})\n` +
                        "    except:\n" +
                        "        pass\n" +
                        // 进循环前先把五行数值画一遍：即使循环里任何一步出问题，
                        // 屏幕也不会只剩「方框 + 横线」看不到数据
                        "    try:\n" +
                        "        _mc0 = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                        ind(draws.concat(avgDraw("_mc0")), 2) +
                        "\n" +
                        "    except:\n" +
                        "        pass\n" +
                        "    _run = 0\n" +
                        "    _tick = 0\n" +
                        "    while True:\n" +
                        // ★ 循环体整体包 try：屏幕 / 电机 / 传感器任何一步抛异常
                        //   都只停车并在标题栏显示 ERR，绝不让程序退出
                        //   （退出后屏幕停在半成品画面、按钮也点不动）
                        "        try:\n" +
                        // ★ 右键 = 退出。正在巡线时先停车再退，不能把车留在跑着的状态。
                        "            if rcu.GetRightButton():\n" +
                        "                if _run == 1:\n" +
                        "                    try:\n" +
                        "                        _drv_stop()\n" +
                        "                    except:\n" +
                        "                        pass\n" +
                        "                return\n" +
                        "            if rcu.GetLeftButton():\n" +
                        ind(reset, 4) +
                        "\n" +
                        "            _tx, _ty = _ui_touch()\n" +
                        "            if _tx > 0:\n" +
                        "                if _run == 0:\n" +
                        `                    if ${BTN_X} <= _tx and _tx <= ${BTN_X + BTN_W} and ${BTN_Y} <= _ty and _ty <= ${BTN_Y + BTN_H}:\n` +
                        ind(reset, 6) +
                        "\n" +
                        "                        try:\n" +
                        "                            _drv_reset()\n" +
                        "                        except:\n" +
                        "                            pass\n" +
                        "                        _run = 1\n" +
                        "                        _tick = 2\n" + // 下一拍立刻重画数值，不留空白
                        "                        _mc_btn(1)\n" +
                        "                else:\n" +
                        "                    _run = 0\n" +
                        "                    try:\n" +
                        "                        _drv_stop()\n" +
                        "                    except:\n" +
                        "                        pass\n" +
                        "                    _tick = 2\n" +
                        `                    _mc_btn(0, ${spd})\n` +
                        "            if _run == 1:\n" +
                        "                try:\n" +
                        `                    _drv_step(${spd})\n` +
                        "                except Exception as _e:\n" +
                        // 巡线一拍里任何异常（阵列没接 / 读阈值失败）都停车回静态页，
                        // 不能把程序打死留个黑屏
                        "                    _run = 0\n" +
                        "                    try:\n" +
                        "                        _drv_stop()\n" +
                        "                    except:\n" +
                        "                        pass\n" +
                        "                    _tick = 2\n" +
                        `                    _mc_btn(0, ${spd})\n` +
                        "                    _mc_err(_e)\n" +
                        "                _tick = _tick + 1\n" +
                        "                if _tick >= 3:\n" +
                        "                    _tick = 0\n" +
                        "                    try:\n" +
                        "                        avg = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                        "                    except:\n" +
                        "                        avg = 0\n" +
                        "                    try:\n" +
                        frameDraw +
                        "\n                    except:\n" +
                        "                        pass\n" +
                        "                rcu.SetWaitForTime(0.02)\n" +
                        "            else:\n" +
                        "                try:\n" +
                        "                    avg = int((motor.GetMotorCode(1) + motor.GetMotorCode(2)) / 2)\n" +
                        "                except:\n" +
                        "                    avg = 0\n" +
                        "                try:\n" +
                        ind(draws.concat(avgDraw("avg")), 5) +
                        "\n" +
                        "                except:\n" +
                        "                    pass\n" +
                        "                rcu.SetWaitForTime(0.1)\n" +
                        "        except Exception as _e:\n" +
                        "            _run = 0\n" +
                        "            try:\n" +
                        "                _drv_stop()\n" +
                        "            except:\n" +
                        "                pass\n" +
                        "            _mc_err(_e)\n" +
                        "            try:\n" +
                        "                rcu.SetWaitForTime(0.1)\n" +
                        "            except:\n" +
                        "                pass\n";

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
                    // 刚按下时固件触摸滤波偶尔会把坐标清成 0：按住状态下重读几次
                    L.push(I + "        _p_x = 0");
                    L.push(I + "        _p_y = 0");
                    L.push(I + "        _p_k = 0");
                    L.push(I + "        while _p_k < 12:");
                    L.push(I + "            _p_x = rcu.GetTouchScreenX()");
                    L.push(I + "            _p_y = rcu.GetTouchScreenY()");
                    L.push(I + "            if _p_x > 2 and _p_y > 2:");
                    L.push(I + "                break");
                    L.push(I + "            _p_k = _p_k + 1");
                    L.push(I + "            rcu.SetWaitForTime(0.02)");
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
                    // ★ 点空白处（标题栏 / 屏幕边缘）不执行任何任务。
                    //   只按「最近格子」判的话，最下面那条标题栏离最下排格子最近：
                    //   E6 上点「点击执行」那行字（y≈300）会选中任务7，
                    //   点右下角会选中任务8 —— 而任务8 是「全部执行」，
                    //   手指碰一下整台车就动起来了。这里再按格子矩形兜一道。
                    L.push(I + "        if _p_sel > 0:");
                    L.push(I + "            _p_r = _p_rects[_p_sel - 1]");
                    L.push(
                        I +
                            "            if _p_x < _p_r[0] - 8 or _p_x > _p_r[0] + _p_r[2] + 8 or _p_y < _p_r[1] - 8 or _p_y > _p_r[1] + _p_r[3] + 8:"
                    );
                    L.push(I + "                _p_sel = 0");
                    L.push(I + "        _p_live = []");
                    L.push(I + "        rcu.SetLCDClear(0x0000)");
                    // 任务体是阻塞的（比如 PID 的巡线距离要跑几米）时，清屏后如果什么都不画，
                    // 整个运行期间屏幕就是黑的，看起来像死机。先写一行「运行中」，
                    // 注册了每帧刷新的显示积木会在下一拍把整屏盖掉（基本看不到这一行）。
                    L.push(I + "        if _p_sel > 0:");
                    L.push(I + "            rcu.SetDisplayStringXY(8, 12, _p_names[_p_sel - 1], 0x07FF, 0x0000, 0)");
                    L.push(I + "            rcu.SetDisplayStringXY(8, 36, \"运行中...\", 0x8410, 0x0000, 0)");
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
                block_RecActionQmZxNvRbLhJd: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("motor");
                    ScratchBlocks.Python.Import("servo");

                    const Py = ScratchBlocks.Python;

                    // 舵机端口：0 = 不记录，1~8 = 读那个端口的数字舵机角度
                    const port = String(
                        block.getFieldValue("AR_SERVO") || "1"
                    );

                    const sh =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6"
                            ? "240"
                            : "320";

                    // 面板里也照常生成。面板点完格子是「阻塞调用任务函数」，
                    // 执行期间面板不画屏、不轮询触摸，所以这里再开一套触摸界面
                    // 不会打架。panel=1 只改一件事：点「完成」看完汇总直接回面板，
                    // 而不是回记录界面等你再点一次。
                    const panel = inPanel() ? "1" : "0";

                    Py.functionNames_["界面工具"] = uiCore(screenW(sh));
                    Py.functionNames_["动作记录"] = REC_CORE;

                    return (
                        "record_actions(" +
                        port +
                        ", " +
                        sh +
                        ", " +
                        panel +
                        ")\r\n"
                    );
                },
                block_SiteLearnQzXvBnMkLpRt: function (block) {
                    ScratchBlocks.Python.Import("rcu");
                    ScratchBlocks.Python.Import("sensor");
                    ScratchBlocks.Python.Import("trace");

                    const Py = ScratchBlocks.Python;

                    let secs = "";
                    try {
                        secs = Py.valueToCode(block, "SITE_SEC", 16);
                    } catch (e) {
                        secs = "";
                    }
                    if (!secs) secs = "8";

                    // 屏高：M6 是 240（横屏），E6/E7 是 320（竖屏）。
                    // 面板里按钮的坐标和宽度都按这个值算，所以必须传对。
                    const sh =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6"
                            ? "240"
                            : "320";

                    Py.functionNames_["界面工具"] = uiCore(screenW(sh));
                    Py.functionNames_["场地学习"] = SITE_CORE;

                    // 模式不再由积木选：site_panel 内部读 E007，
                    // 4 光电出「P2P3 / P1P4」两个按钮，循迹卡出「CH345 / CH1267」两个按钮
                    return "site_panel(" + secs + ", " + sh + ")\r\n";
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
                    if (!spd) spd = "50";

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

                    // 0 = 白线  1 = 黑线（全平台统一）
                    const lineVal = String(
                        block.getFieldValue("TUNE_COLOR") || "1"
                    );

                    // 屏高：M6 是 240，E6/E7 是 320，用来算结果显示的起始纵坐标
                    const sh =
                        TeStQmZxNvRbLhJdWkCpBlock._detectDevice() === "M6"
                            ? "240"
                            : "320";

                    // 面板里跑：结果停在屏幕上等你看完再返回
                    const hold = inPanel() ? "1" : "0";

                    Py.functionNames_["界面工具"] = uiCore(screenW(sh));
                    Py.functionNames_["自动整定PID"] = TUNE_CORE;

                    return (
                        "autotune_pid(" +
                        spd +
                        ", " +
                        amp +
                        ", " +
                        secs +
                        ", " +
                        lineVal +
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
                    text: "显示角度 [menu_KmTtvwKsxqccPDNHoIPt]",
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
                                // ★ 最后一格是「全部执行」按钮，不是写积木的地方。
                                //   往里面放积木，会在任务1~N-1 全跑完之后再多跑一段，
                                //   和「点一下就按顺序跑完所有任务」的预期不符。
                                //   标签上直接写出来，比事后看文档管用。
                                //   E6/E7 是 8 格 -> 任务8；M6 是 6 格 -> 任务6。
                                arr.push(
                                    "任务" + i + " · 全部执行（本格别放积木）"
                                );
                            } else if (i > n) {
                                arr.push("任务" + i + " · 当前控制器不使用");
                            } else {
                                arr.push("任务" + i);
                            }
                        }
                        arr.push(
                            "点击任务格执行；最后一格是「全部执行」按钮，那一格不要放积木；带显示积木的任务会独占屏幕"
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
                    // 巡线速度填 0 = 只看编码（老用法）；填 20~100 = 屏幕上
                    // 多一个「开始巡线」按钮，点了车沿线跑，点屏幕任意处停，
                    // 停下后编码值就停在那一段，直接读数。
                    text: "显示马达编码值 巡线速度 [DRV_SPD] 线色 [DRV_COLOR]",
                    arguments: {
                        DRV_SPD: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "0",
                        },
                        DRV_COLOR: {
                            type: ArgumentType.STRING,
                            menu: "menu_tune_color",
                            // 默认黑线（值 1）。0 = 白线 / 1 = 黑线，
                            // 和 PID巡线 的「初始化 巡线颜色」默认值一致
                            defaultValue: "1",
                        },
                    },
                },
                {
                    opcode: "block_RecActionQmZxNvRbLhJd",
                    blockType: "command",
                    // 拖进程序就生效，不需要 E008。
                    // 每做完一步动作点一次「记录动作」，全部跑完点「完成」看汇总。
                    // 舵机端口 0 = 不记录（只记编码和转角）。
                    text: "动作记录 舵机端口 [AR_SERVO]",
                    arguments: {
                        AR_SERVO: {
                            type: ArgumentType.STRING,
                            menu: "menu_ar_servo",
                            defaultValue: "1",
                        },
                    },
                },
                {
                    opcode: "block_SiteLearnQzXvBnMkLpRt",
                    blockType: "command",
                    text: "场地学习 每组扫描 [SITE_SEC] 秒",
                    arguments: {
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
                            // 默认黑线（值 1）。0 = 白线 / 1 = 黑线
                            defaultValue: "1",
                        },
                        TUNE_SPD: {
                            type: ArgumentType.NUMBER,
                            defaultValue: "50",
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
                menu_tune_color: "menu_tune_color",
                menu_servo_type: "menu_servo_type",
                menu_servo_port: "menu_servo_port",
                menu_servo_dir: "menu_servo_dir",
                menu_servo_state: "menu_servo_state",
                menu_servo_speed: "menu_servo_speed",
                menu_servo_wait: "menu_servo_wait",
                menu_ar_servo: "menu_ar_servo",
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

    menu_tune_color() {
        // ★ 全平台统一：0 = 白线，1 = 黑线（和 PID巡线 的「初始化 巡线颜色」一致）
        //   显示顺序仍是「黑线 / 白线」，只是把值改成和 PID巡线 一样，
        //   这样两边生成的代码里同一个数字代表同一种线。
        return [
            {
                text: "黑线",
                value: "1",
            },
            {
                text: "白线",
                value: "0",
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

    menu_ar_servo() {
        // 动作记录要读舵机实际角度，只有数字舵机能读；
        // 模拟舵机（180 度 / 小型）读不到，选「不记录」免得汇总页出现 -- 的坑
        const out = [
            {
                text: "不记录",
                value: "0",
            },
        ];
        for (let i = 1; i <= 8; i++) {
            out.push({
                text: "P" + i,
                value: String(i),
            });
        }
        return out;
    }

    block_xWknoQCrmKNXfagDMbhD(args) {}
    block_SDOoSPfptMHWVQfTGqXo(args) {}
    block_FjInpFeJYPtLtZVDyiWP(args) {}
    block_ZBtSNzlYrFppaVxQtmWO(args) {}
    block_vFKdnEQUZCVetfTBMaFH(args) {}
    block_MtKpWnQeRbXyZvLhJsDf(args) {}
    block_RecActionQmZxNvRbLhJd(args) {}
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
