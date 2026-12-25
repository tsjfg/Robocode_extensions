const { ArgumentType, BlockType, ScratchBlocks, formatMessage, send } =
    window.Scratch;

/**
 * C6 PID巡线 扩展（C6XunXian0001）
 *
 * 适配硬件（固定接线，见 README）：
 *   - 控制器：C6-RCU（3.7V 锂电）
 *   - 循迹卡：BE-1157，插 P1 口，7 路通道 1~7
 *   - 马达  ：BE-3581（360 编码/圈），左马达 M1、右马达 M2
 *
 * ★ C6 没有马达转向拨码：左马达必须在程序里设成「反向」。
 *   底层 motor_init_dir() 会调用 motor.SetMotorDirection(1, 1)（M1 反向）
 *   和 motor.SetMotorDirection(2, 0)（M2 正向），之后正速度 = 两轮都向前。
 *
 * 结构参照「PID巡线」扩展：
 *   - _generateCode() 返回 { Python: { opcode: fn } }
 *   - 用 ScratchBlocks.Python.Import("模块") 引入 rcu / math / motor / trace（time 在 now_s 里按需 import）
 *   - 用 ScratchBlocks.Python.functionNames_["C6巡线_底层"] 按需注入底层
 *   - 用 ScratchBlocks.Python.valueToCode(block, "参数", 16) 取输入
 *   - 用 block.getFieldValue("下拉名") 取下拉菜单
 */
class C6XunXian0001Block {
    constructor(runtime) {
        /**
         * The runtime instantiating this block package.
         * @type {Runtime}
         */
        this.runtime = runtime;
    }

    static _generateCode() {
        /**
         * 底层分段：按「哪些积木需要它」用位标记按需拼进 functionNames_，
         * 不把整段底层塞进只用了「初始化」的程序（C6 内存更宽裕，但小代码下载快、好排查）。
         *   1 初始化 / 2 设置PID / 4 巡线遇路口停 / 8 巡线距离 / 16 转到线
         *   32 走距离 / 64 转编码值 / 128 转角度 / 256 车身对齐
         */
        const B = {
            init: 1,
            pidset: 2,
            junction: 4,
            xdistance: 8,
            turnline: 16,
            gostraight: 32,
            turnbmz: 64,
            turnangle: 128,
            align: 256,
        };
        const ALL = 511;   // 所有积木都要用到的公共底层

        const CORE_PARTS = [
            // ================= 公共底层：参数 =================
            [ALL, `# ============================================================
#  C6 PID 巡线底层  —— 由「C6 PID巡线」扩展自动生成
#
#  硬件接线（固定）：
#      控制器 : C6-RCU（内置 3.7V 锂电池）
#      循迹卡 : BE-1157，插 P1 口，7 路通道 1~7
#      马达   : BE-3581（360 编码/圈），左马达 M1 / 右马达 M2
#
#  ★ C6 没有马达转向拨码：左马达必须在程序里设成「反向」。
#    motor_init_dir() 会做这件事：M1 反向 + M2 正向，之后正速度 = 两轮都向前，
#    编码器同号。每个动作开头还会再检查一次（ensure_dir），就算程序里
#    忘了放「初始化」积木也不会跑反。
#
#  循线算法：循迹卡 7 路重心法
#      权重 [-3,-2,-1,0,+1,+2,+3]，误差归一化到 ±100
#      有对比度 -> 用模拟值（寄存器 21~27）做连续加权
#      直道 / 路口 / 全白 -> 自动退回二值（0 / 100），不放大噪声
#      压线电平固定：黑线 = 压线读 1，白线 = 压线读 0（由「初始化 巡线颜色」决定）
#
#  运动控制：电池电压补偿、匀加匀减（每周期实测标定）、大偏差降速 + 弯道前馈、
#            脱线满舵找线、路口缓冲、停滞保护，全部内置。
# ============================================================

# ---------------- 硬件 / 巡线参数 ----------------
PID_MOTOR_L = 1          # 左马达 M1（初始化时设反向）
PID_MOTOR_R = 2          # 右马达 M2（正向）
PID_TRACE_PORT = 1       # 循迹卡 BE-1157 插在 P1
PID_LINE_COLOR = 1       # 1 = 黑线，0 = 白线

PID_KP_DEFAULT = 0.3     # 默认 PID（循迹卡重心法，±100 量纲）
PID_KI_DEFAULT = 0.0
PID_KD_DEFAULT = 1.6
PID_KP = PID_KP_DEFAULT
PID_KI = PID_KI_DEFAULT
PID_KD = PID_KD_DEFAULT
PID_SET_ON = 0           # 1 = 用「设置PID」积木填的值

PID_BASE = 50            # 巡线基础速度缺省值
PID_MAX_OUT = 60         # 差速限幅（±）
PID_MIN_SUM = 30         # 7 路黑度总和低于它 = 整排没压线（脱线）
PID_SIGN_TH = 3          # 误差超过它才记录「线在哪边」
PID_I_LIMIT = 1000       # 积分限幅
PID_DEADZONE = 0         # 电机死区（速度单位），实测后填
PID_GAIN_SP = 0          # 速度自适应：0 关闭；50 = 速度 50 系数 1

# ---------------- 循迹卡（BE-1157）参数 ----------------
#  模拟值寄存器 = 20 + 通道号（通道 1~7 -> 21~27），数字状态 = 通道号 1~7
#  BE-1157 模拟值量程可能是 12 位（0~4095）也可能是 8 位（0~255），
#  代码按当次读到的最大值自动选门槛，两种固件都能用。
PID_TRACE_ANALOG = 1        # 1 = 模拟值连续加权（默认）；0 = 只用二值
PID_TRACE_CONTRAST = 300    # 12 位量程：极差小于它 -> 退回二值
PID_TRACE_CONTRAST8 = 30    # 8 位量程：极差小于它 -> 退回二值
PID_TRACE_ON = 50           # 黑度 >= 50 才算这一路压线
PID_TRACE_LEVEL = -1        # -1 = 按巡线颜色（黑线 1 / 白线 0）；0 / 1 = 强制
PID_W7 = [-3, -2, -1, 0, 1, 2, 3]

# ---------------- 大偏差降速 / 弯道前馈 ----------------
PID_SLOW_ERR = 60        # 误差超过它开始降速（0 = 关闭）
PID_SLOW_MIN = 0.4       # 误差满量程时基础速度保留的比例
PID_SLOW_FLOOR = 15      # 降速后的最低基础速度（0 = 不设下限）
PID_SLOW_LEAD = 1.0      # 弯道前馈：误差还在变大时按变化率提前降速

# ---------------- 过虚线 / 短暂丢线 ----------------
PID_GAP_TIME = 0.30      # 连续丢线不超过这么久 = 过虚线 / 断线缺口：保持直行、不找线（0 = 关闭）
PID_GAP_KEEP = 0.5       # 过虚线期间保留上次转向的比例（每拍乘一次，0 = 立刻回正）
PID_GAP_HOLD = 15        # 没有时钟时的兜底：丢线超过这么多拍才开始找线

# ---------------- 匀加匀减 / 停滞保护 ----------------
PID_GO_TIMEOUT = 3.0     # 编码值连续这么久没增长 = 卡住（0 = 关闭）
PID_ACC = 1.5            # 每周期加速度（速度单位）
PID_DEC = 10.0           # 每周期最大减速度（速度单位）
PID_STOP_V = 4           # 到点蠕行速度
PID_STOP_SETTLE = 0.002  # 溜停系数：停车后等 速度×此值 秒
PID_BRAKE = 0            # 1 = 停车前反相点刹一下

# ---------------- 路口 ----------------
PID_JUNC_EDGE = 1        # 最外侧连续几路压线才算（1~3）
PID_JUNC_HOLD = 3        # 连续命中几拍才算真路口
PID_JUNC_LEAVE = 1       # 连着两块同类型路口：第二块先开出脚下路口
PID_JUNC_LEAVE_MAX = 2.0 # 开出去最多花多少秒（保险丝）
PID_JUNC_LEAVE_HOLD = 3  # 连续几拍确认「已离开路口」
PID_JUNC_BEEP = 1        # 确认路口立刻短鸣一声
PID_JUNC_BEEP_T = 0.06   # 短鸣时长（秒）
PID_JUNC_QUIET = 0       # 过路口后几拍不累积分、不算 D（0 = 关闭）
PID_OUT_BMP = 150        # 「冲出+转」类路口的冲出距离（编码值，约 9.2cm）；「初始化」积木会覆盖它

# ---------------- 电池电压补偿（C6 = 3.7V 锂电） ----------------
#  rcu.GetInVotage() 返回 0~100（单位 0.1V）：3.7V -> 37
#  换新电池时读一次填到 PID_VOLT_REF；K 被钳在 [0.7, 1.3] 防读数异常
PID_VOLT_REF = 37.0
PID_VOLT_K = 1.0
PID_VOLT_K_MIN = 0.7
PID_VOLT_K_MAX = 1.3

# ---------------- 转向 / 对齐 / 找线 ----------------
PID_TURN_SPEED = 40     # 「转到线」转速
PID_TURN_SP = 40        # 「转角度」转速
PID_TURN_MAX = 10000    # 「转到线」最多等多少拍
PID_ALIGN_SP = 25       # 「车身对齐」转速
PID_ALIGN_MAX = 1200    # 「车身对齐」最大转角（编码值）
PID_ALIGN_FLIP = 0      # 对齐方向整体翻转（传感器装反时改 1）
PID_ALIGN_SEARCH = 70   # 「车身对齐」大歪角找线：往一侧转这么多编码值还没找到就换方向
PID_FIND_SP = 30
PID_FIND_MAX = 2500

# ---------------- 「转角度」几何参数 ----------------
#  BE-3581 每圈 360 编码值；轮径默认 7cm（天璇套装）；左右轮距离用「初始化」积木填（单位：厘米）
PID_WHEEL_D = 7.0       # 轮径 cm（默认按 70mm 轮胎，天璇套装）
PID_WHEEL_B = 16.0      # 左右轮距离 cm 默认值（「初始化」积木填的厘米数会覆盖它）
PID_ENC_CPR = 360       # BE-3581 每圈编码值
PID_TURN_TRIM = 1.0     # 转角修正：转多了 0.95，转少了 1.05
PID_TURN_SLOW = 30      # 目标编码值小于它时自动降速
`],

            // ================= 公共底层：状态 / 设置 / 马达方向 =================
            [ALL, `# ---------------- 运行状态 ----------------
_dir_ok = [0]            # 马达方向是否已经设过
_junc_quiet = 0          # 路口缓冲期剩余拍数
_junc_stop = 0           # 上一块「巡线遇路口停」停在哪种路口上

def now_s():
    # 秒级时间：C6 用 rcu.GetSysTime()（毫秒 -> 秒）；读不到再退回 time.time()
    try:
        return rcu.GetSysTime() / 1000.0
    except:
        try:
            import time
            return time.time()
        except:
            return 0.0

def line_color():
    return PID_LINE_COLOR

def set_line_color(v):
    global PID_LINE_COLOR
    if int(v) != 0:
        PID_LINE_COLOR = 1
    else:
        PID_LINE_COLOR = 0

def set_pid_override(kp, ki, kd):
    # 「设置PID Kp Ki Kd」积木调用；float() 防止生成器把输入当字符串传进来
    global PID_KP, PID_KI, PID_KD, PID_SET_ON
    PID_KP = float(kp)
    PID_KI = float(ki)
    PID_KD = float(kd)
    PID_SET_ON = 1

def clear_pid_override():
    # 回到默认参数（需要时在 Python 里手写调用）
    global PID_KP, PID_KI, PID_KD, PID_SET_ON
    PID_KP = PID_KP_DEFAULT
    PID_KI = PID_KI_DEFAULT
    PID_KD = PID_KD_DEFAULT
    PID_SET_ON = 0

def motor_init_dir():
    # ★ C6 没有马达转向拨码：左马达 M1 必须在程序里设成「反向」，
    #   右马达 M2 设「正向」。设好之后正速度 = 两轮都向前，编码器同号。
    #   direction 取值（C6 官方块）：0 = 正向，1 = 反向
    motor.SetMotorStop(PID_MOTOR_L)
    motor.SetMotorStop(PID_MOTOR_R)
    motor.SetMotorDirection(PID_MOTOR_L, 1)
    motor.SetMotorDirection(PID_MOTOR_R, 0)
    _dir_ok[0] = 1

def ensure_dir():
    # 每个动作开头调一次：万一程序里没放「初始化」积木，也不会跑反
    if _dir_ok[0] == 0:
        motor_init_dir()

def init_line(lc, out_bmp=150, wheelbase=16):
    # 「初始化 巡线颜色 [黑线/白线] 冲出距离 [编码值] 左右轮距离 [厘米]」积木生成的就是这一行
    #   out_bmp  : 「冲出+转」类路口向前冲出的距离（编码值），默认 150（约 9.2cm）
    #              允许 0 ~ 3000，超范围自动钳位
    #   wheelbase: 左右轮距离（轮距），单位 厘米（左右轮着地点中心距），直接存进 PID_WHEEL_B
    #              例：16 或 12.5；允许 4 ~ 50 厘米，超范围自动钳位
    global PID_WHEEL_B, PID_OUT_BMP
    set_line_color(lc)
    ob = float(out_bmp)
    if ob < 0.0:
        ob = 0.0
    elif ob > 3000.0:
        ob = 3000.0
    PID_OUT_BMP = ob
    wb = float(wheelbase)
    if wb < 4.0:
        wb = 4.0
    elif wb > 50.0:
        wb = 50.0
    PID_WHEEL_B = wb
    motor_init_dir()
    volt_update()
    pid_reset()
`],

            // ================= 公共底层：循迹卡读取 =================
            [ALL, `# ---------------- 循迹卡 7 路读取 ----------------
_level_now = -1          # 本周期压线电平（黑线 1 / 白线 0）；-1 = 本周期还没取
_trace_raw = [0, 0, 0, 0, 0, 0, 0, 0]   # 本周期 7 路模拟值，下标 1~7
_trace_lo = 0
_trace_hi = 0
_trace_ok = False        # 本周期极差够不够大（够大才用模拟值）

def trace_refresh():
    # 一次读 7 路模拟值（寄存器 20 + 通道号），算极差，判断本周期能不能用模拟值
    global _trace_lo, _trace_hi, _trace_ok
    lo = 4095
    hi = 0
    for i in range(1, 8):
        v = trace.GetTraceV2I2C(PID_TRACE_PORT, 20 + i)
        if v < 0:
            v = 0
        elif v > 4095:
            v = 4095
        _trace_raw[i] = v
        if v < lo:
            lo = v
        if v > hi:
            hi = v
    _trace_lo = lo
    _trace_hi = hi
    if hi > 255:
        ok = (hi - lo) >= PID_TRACE_CONTRAST
    else:
        ok = (hi - lo) >= PID_TRACE_CONTRAST8
    if ok:
        # 模拟值靠「当拍极差」归一化：4 路以上同时压线（路口横线 / T 字横杠）时整排几乎全黑，
        # 模拟值之间只剩传感器个体差异，归一化会把部分压线通道算成「没压线」-> 直接退回二值
        lv = trace_level()
        cnt = 0
        for i in range(1, 8):
            if trace.GetTraceV2I2CState(PID_TRACE_PORT, i) == lv:
                cnt = cnt + 1
        if cnt >= 4:
            ok = False
    _trace_ok = ok

def trace_black(i):
    # 第 i 路的「黑度」1~100：压得越深越接近 100
    # 极差不够（直道 / 全白 / 路口 / 没插卡）-> 一律 100，等于退回二值
    if not _trace_ok:
        return 100.0
    span = _trace_hi - _trace_lo
    if span <= 0:
        return 100.0
    if line_color() == 1:
        n = (_trace_hi - _trace_raw[i]) * 100.0 / span
    else:
        n = (_trace_raw[i] - _trace_lo) * 100.0 / span
    if n < 1.0:
        return 1.0
    if n > 100.0:
        return 100.0
    return n

def trace_level():
    # 压线时通道读到几：黑线 = 1，白线 = 0（BE-1157 固定如此，不用猜）
    if PID_TRACE_LEVEL >= 0:
        return PID_TRACE_LEVEL
    return line_color()

def refresh_level():
    # 每个巡线周期开头调用一次，本周期后面所有 on_line 都复用
    global _level_now
    _level_now = trace_level()

def on_line(i):
    # 第 i 路是否压线（数字量口径）
    if _level_now < 0:
        refresh_level()
    return trace.GetTraceV2I2CState(PID_TRACE_PORT, i) == _level_now

def line_on(i):
    # 「第 i 路是否压线」统一入口：模拟值有效用黑度判，否则退回数字量
    if PID_TRACE_ANALOG == 1 and _trace_ok:
        return trace_black(i) >= PID_TRACE_ON
    return on_line(i)

def read_black(i):
    # 第 i 路的黑度：100 = 压得最深，0 = 没压线（重心法用）
    if PID_TRACE_ANALOG == 1 and _trace_ok:
        v = trace_black(i)
        if v < PID_TRACE_ON:
            return 0
        return v
    if on_line(i):
        return 100
    return 0
`],

            // ================= 公共底层：运动学（死区 / 降速 / 加减速 / 电压 / 输出） =================
            [ALL, `# ---------------- 电机死区：限幅 -> 补偿 -> 再限幅 ----------------
def dead_zone(sp):
    sp = max(-100.0, min(100.0, sp))
    if PID_DEADZONE <= 0:
        return int(sp)
    if -0.5 < sp < 0.5:
        return 0
    sign = 1 if sp > 0 else -1
    a = PID_DEADZONE + abs(sp) * (100.0 - PID_DEADZONE) / 100.0
    return sign * int(min(100.0, a))

def gain_speed(turn, sp):
    # 速度自适应：turn × 速度 / 基准速度（PID_GAIN_SP = 0 时不变）
    if PID_GAIN_SP <= 0 or sp <= 0:
        return turn
    return turn * (sp / PID_GAIN_SP)

def slow_speed(sp, err, derr=0.0):
    # 大偏差自动降速（直角弯）+ 弯道前馈（误差还在变大时提前降速）
    if PID_SLOW_ERR <= 0 or sp <= 0:
        return sp
    a = math.fabs(err)
    if PID_SLOW_LEAD > 0 and err * derr > 0:
        a = a + math.fabs(derr) * PID_SLOW_LEAD
        if a > 100.0:
            a = 100.0
    if a <= PID_SLOW_ERR:
        return sp
    span = 100.0 - PID_SLOW_ERR
    if span <= 0:
        return sp * PID_SLOW_MIN
    t = (a - PID_SLOW_ERR) / span
    if t > 1.0:
        t = 1.0
    k = 1.0 - (1.0 - PID_SLOW_MIN) * t
    if k < PID_SLOW_MIN:
        k = PID_SLOW_MIN
    r = sp * k
    if PID_SLOW_FLOOR > 0 and r < PID_SLOW_FLOOR and PID_SLOW_FLOOR < sp:
        r = PID_SLOW_FLOOR
    return r

def junc_quiet_set():
    global _junc_quiet
    _junc_quiet = PID_JUNC_QUIET

def junc_quiet_tick():
    global _junc_quiet
    if _junc_quiet > 0:
        _junc_quiet = _junc_quiet - 1
        return True
    return False

# ---------------- 匀加速 / 匀减速 ----------------
def ramp(cur, want_sp, remain, step):
    # 官方线性减速律（go_bmp.c 同款）：remain <= 10 个周期时按 remain/10 + 蠕行 减速。
    # 不同之处：把「速度 1 = 每周期多少编码值」改成每周期用实测 step / |cur| 现算。
    #   C6 的主频、循迹卡 I2C 耗时和 E6 不同，写死标定值（E6 上是 2.0）在 C6 上会差
    #   好几倍，减速点会完全不对；实测现算则换控制器、换电池都不用重标。
    #   cur: 当前命令速度（带符号） want_sp: 目标巡航速度 remain: 剩余编码值 step: 本周期增量
    w = math.fabs(want_sp)
    if w < 1.0:
        w = 1.0
    v = math.fabs(step)
    a = math.fabs(cur)
    if v > 0.05 and a >= 1.0:
        creep = v * (PID_STOP_V / a)       # 蠕行速度折算成 编码值/周期
        if remain <= 10.0 * (v - creep) and v > creep:
            want = (remain / 10.0 + creep) * a / v
            if want > w:
                want = w
            if want < a - PID_DEC:
                want = a - PID_DEC
            floor_v = PID_STOP_V if a > PID_STOP_V else a
            if want < floor_v:
                want = floor_v
            if cur < 0:
                want = -want
            return want
    if cur < want_sp:
        return min(want_sp, cur + PID_ACC)
    if cur > want_sp:
        return max(want_sp, cur - PID_DEC)
    return cur

# ---------------- 电池电压补偿 ----------------
def volt_update():
    # 每个动作开头调一次：PID_VOLT_K = 基准电压 / 实测电压
    global PID_VOLT_K
    v = rcu.GetInVotage()
    if v > 200:
        v = v / 100.0          # 兼容 0.01V 口径（3700 -> 37）
    elif v < 10:
        v = v * 10.0           # 兼容直接给 V 的固件（3.7 -> 37）
    if v > 0:
        k = PID_VOLT_REF / v
        if k < PID_VOLT_K_MIN:
            k = PID_VOLT_K_MIN
        if k > PID_VOLT_K_MAX:
            k = PID_VOLT_K_MAX
        PID_VOLT_K = k

# ---------------- 速度控制 ----------------
def speed_control(spl, spr):
    # 电压补偿 -> 限幅 -> 写两个马达
    spl = max(-100, min(100, spl * PID_VOLT_K))
    spr = max(-100, min(100, spr * PID_VOLT_K))
    motor.SetMotor(PID_MOTOR_L, int(spl))
    motor.SetMotor(PID_MOTOR_R, int(spr))

def wheel_dist():
    # 走过的距离：两轮编码绝对值的平均（取绝对值是为了满舵反转时距离仍在增长）
    return (math.fabs(motor.GetMotorCode(PID_MOTOR_L)) + math.fabs(motor.GetMotorCode(PID_MOTOR_R))) / 2.0
`],

            // ================= 公共底层：巡线 PID 核心 =================
            [ALL, `# ---------------- 巡线核心：7 路重心法 PID ----------------
_pid_integral = 0.0
_pid_last_err = 0.0
_pid_last_sign = 0
_pid_was_lost = False
_pid_first = True
_pid_lost_t = 0.0        # 本次开始丢线的时刻（秒）；0 = 没丢线
_pid_lost_n = 0          # 没有时钟时用来数丢线拍数

def pid_reset():
    global _pid_integral, _pid_last_err, _pid_last_sign, _pid_was_lost, _pid_first, _pid_lost_t, _pid_lost_n
    _pid_integral = 0.0
    _pid_last_err = 0.0
    _pid_last_sign = 0
    _pid_was_lost = False
    _pid_first = True
    _pid_lost_t = 0.0
    _pid_lost_n = 0

def xunxian_once(speed=None):
    # 巡线一个周期：读传感器 -> 算 PID -> 写两个马达
    global _pid_integral, _pid_last_err, _pid_last_sign, _pid_was_lost, _pid_first, _pid_lost_t, _pid_lost_n
    if speed is None:
        speed = PID_BASE
    ensure_dir()
    quiet = junc_quiet_tick()
    if PID_TRACE_ANALOG == 1:
        trace_refresh()
    refresh_level()
    sum_v = 0.0
    sum_w = 0.0
    for i in range(7):
        v = read_black(i + 1)
        sum_v = sum_v + v
        sum_w = sum_w + v * PID_W7[i]
    if sum_v < PID_MIN_SUM:
        # 整排没压线：先按「过虚线 / 断线缺口」处理，丢太久才满舵找线
        if PID_GAP_TIME <= 0:
            lost_long = True
        else:
            t_now = now_s()
            if t_now > 0:
                if _pid_lost_t <= 0.0:
                    _pid_lost_t = t_now
                lost_long = (t_now - _pid_lost_t) >= PID_GAP_TIME
            else:
                _pid_lost_n = _pid_lost_n + 1
                lost_long = _pid_lost_n >= PID_GAP_HOLD
        if not lost_long:
            # 刚丢线：不猛打方向，保留上次转向并逐拍回正（过虚线就稳在这条直线上）
            error = _pid_last_err * PID_GAP_KEEP
        elif _pid_last_sign > 0:
            error = 100.0
        elif _pid_last_sign < 0:
            error = -100.0
        else:
            error = 0.0
        now_lost = True
    else:
        # 压线：加权平均求连续偏差
        _pid_lost_t = 0.0
        _pid_lost_n = 0
        error = sum_w / sum_v * 33.0
        now_lost = False
        if error > PID_SIGN_TH:
            _pid_last_sign = 1
        elif error < -PID_SIGN_TH:
            _pid_last_sign = -1
    if not now_lost and not quiet:
        # 脱线 / 路口缓冲期不累积分；同号才累加，反号清零（官方同款防饱和）
        if error * _pid_last_err > 0:
            _pid_integral = max(-PID_I_LIMIT, min(PID_I_LIMIT, _pid_integral + error))
        else:
            _pid_integral = 0.0
    if quiet or _pid_first or now_lost or (_pid_was_lost and not now_lost):
        # 第一次 / 刚重新入线 / 路口缓冲期 / 丢线（过虚线）期间：跳过这一次 D，防止误差突跳猛拽
        d_term = 0.0
        skip_d = True
    else:
        d_term = PID_KD * (error - _pid_last_err)
        skip_d = False
    _pid_first = False
    out = PID_KP * error + PID_KI * _pid_integral + d_term
    if skip_d or now_lost:
        derr = 0.0
    else:
        derr = error - _pid_last_err
    speed = slow_speed(speed, error, derr)
    out = gain_speed(out, speed)
    out = max(-PID_MAX_OUT, min(PID_MAX_OUT, out))
    speed_control(dead_zone(speed + out), dead_zone(speed - out))
    _pid_last_err = error
    _pid_was_lost = now_lost
    return error

# ---------------- 提示音 ----------------
def _stall_beep():
    # 双短声：卡住 / 出问题了
    rcu.SetInBeep(1)
    rcu.SetWaitForTime(0.05)
    rcu.SetInBeep(0)
    rcu.SetWaitForTime(0.05)
    rcu.SetInBeep(1)
    rcu.SetWaitForTime(0.05)
    rcu.SetInBeep(0)

def _junc_beep():
    # 单短声：认到路口（和卡死报警的双短声区分开）
    rcu.SetInBeep(1)
    rcu.SetWaitForTime(PID_JUNC_BEEP_T)
    rcu.SetInBeep(0)
`],

            // ================= 路口判断 / 对齐 / 找线（junction 或 align 用到） =================
            [B.junction | B.align, `# ---------------- 路口判断 ----------------
def junction_detect(jtype):
    # jtype: 1 左路口 / 2 右路口 / 3 T 路口
    #   左路口 -> 最左侧连续 k 路压线 + 正中心压线 + 最右侧不是全压
    #   右路口 -> 对称
    #   T 路口 -> 两侧都连续 k 路压线 + 正中心压线
    # 正中心必须压线：真路口 = 横线 + 主线同时存在；虚线段整体偏到一侧时中心是空的
    k = PID_JUNC_EDGE
    if k < 1:
        k = 1
    if k > 3:
        k = 3
    if jtype < 1 or jtype > 3:
        return False
    if jtype == 1 or jtype == 3:
        for i in range(k):
            if not line_on(i + 1):
                return False
    if jtype == 2:
        for i in range(k):
            if not line_on(7 - i):
                return False
    if not line_on(4):
        return False
    if jtype == 1:
        for i in range(k):
            if not line_on(7 - i):
                return True
        return False
    if jtype == 2:
        for i in range(k):
            if not line_on(i + 1):
                return True
        return False
    for i in range(k):
        if not line_on(7 - i):
            return False
    return True

def _junc_leave(jtype, speed):
    # 车正压着 jtype 路口时，先巡线开出去（直到连续 PID_JUNC_LEAVE_HOLD 拍都不在路口）
    # 解决「连着两块选同一种路口，同一个路口被消耗两次」
    hit = 0
    for i in range(PID_JUNC_HOLD * 3):
        if PID_TRACE_ANALOG == 1:
            trace_refresh()
        refresh_level()
        if junction_detect(jtype):
            hit = hit + 1
            if hit >= PID_JUNC_HOLD:
                break
        else:
            hit = 0
        rcu.SetWaitForTime(0.01)
    if hit < PID_JUNC_HOLD:
        return False
    gone = 0
    t0 = now_s()
    d_last = wheel_dist()
    t_move = t0
    guard = 0
    while True:
        xunxian_once(speed)
        guard = guard + 1
        if junction_detect(jtype):
            gone = 0
        else:
            gone = gone + 1
            if gone >= PID_JUNC_LEAVE_HOLD:
                return True
        # 保险丝 1：时间上限
        if PID_JUNC_LEAVE_MAX > 0 and now_s() - t0 >= PID_JUNC_LEAVE_MAX:
            _stall_beep()
            return True
        # 保险丝 2：编码值连续 PID_GO_TIMEOUT 秒没增长 = 卡住
        if PID_GO_TIMEOUT > 0:
            d = wheel_dist()
            if d > d_last:
                d_last = d
                t_move = now_s()
            elif now_s() - t_move > PID_GO_TIMEOUT:
                _stall_beep()
                return True
        # 保险丝 3：两个开关都为 0 时的硬上限
        if guard > 20000:
            _stall_beep()
            return True

# ---------------- 车身对齐 / 找线 ----------------
def _edge_pair():
    return (1, 7)

def _spin(spl, spr):
    speed_control(dead_zone(spl), dead_zone(spr))

def _see_line():
    if PID_TRACE_ANALOG == 1:
        trace_refresh()
    refresh_level()
    for i in range(1, 8):
        if line_on(i):
            return True
    return False

def find_line(dr, speed=0, limit=0):
    # 原地慢转找线（没有积木入口，需要时在 Python 里手写：find_line(1, 30, 0)）
    #   dr: 1 向左找 / 2 向右找；返回 True = 找到了
    dr = int(dr)
    if speed <= 0:
        speed = PID_FIND_SP
    if limit <= 0:
        limit = PID_FIND_MAX
    ensure_dir()
    if _see_line():
        return True
    volt_update()
    motor.SetMotorCode(PID_MOTOR_L)
    motor.SetMotorCode(PID_MOTOR_R)
    v = math.fabs(speed)
    if dr == 1:
        spl = -v
        spr = v
    else:
        spl = v
        spr = -v
    while wheel_dist() < limit:
        _spin(spl, spr)
        if _see_line():
            speed_control(0, 0)
            rcu.SetWaitForTime(0.05)
            return True
    speed_control(0, 0)
    rcu.SetWaitForTime(0.05)
    _stall_beep()
    return False

def align_line(mode, speed=0, limit=0):
    # 原地慢转把车身摆正到横线上：哪一侧压线，就往哪一侧转
    #   mode: 1 左侧对齐 / 2 右侧对齐 / 3 两侧都压线（最常用）
    mode = int(mode)
    if mode < 1 or mode > 3:
        return False
    if speed <= 0:
        speed = PID_ALIGN_SP
    if limit <= 0:
        limit = PID_ALIGN_MAX
    ensure_dir()
    volt_update()
    motor.SetMotorCode(PID_MOTOR_L)
    motor.SetMotorCode(PID_MOTOR_R)
    v = math.fabs(speed)
    turned = 0.0           # 累计转过的编码值（来回转都累加，避免原地摆动时走不完）
    last_d = 0.0
    searching = False      # 歪得比较多（外侧两路压不到线、中间还压着线）：转着找「两侧都压线」
    dir_right = True
    flip_at = 0.0          # 上次换方向时的累计值
    search_at = 0.0        # 开始找线时的累计值（限制最多找多久）
    leg = PID_ALIGN_SEARCH # 当前这一趟最多转多少编码值就换方向
    while True:
        if PID_TRACE_ANALOG == 1:
            trace_refresh()
        refresh_level()
        l = line_on(1)
        r = line_on(7)
        if mode == 1 and l:
            break
        if mode == 2 and r:
            break
        if mode == 3 and l and r:
            break
        if mode == 3 and (not l) and (not r) and (not searching):
            mid = 0
            for i in range(2, 7):
                if line_on(i):
                    mid = mid + 1
            if mid >= 4:
                # 中间还压着 4 路以上：车在横线上只是歪得超过约 22°，转着找回来
                searching = True
                dir_right = True
                flip_at = turned
                search_at = turned
                leg = PID_ALIGN_SEARCH
            else:
                # 中间也没几路压线：车根本不在横线上，原地转也转不出来
                speed_control(0, 0)
                rcu.SetWaitForTime(0.05)
                _stall_beep()
                return False
        if searching:
            if turned - search_at > PID_ALIGN_SEARCH * 6:
                break                      # 找太久没找到：走下面的 ok 判定 -> 报警返回 False
            if turned - flip_at > leg:
                dir_right = not dir_right
                flip_at = turned
                leg = PID_ALIGN_SEARCH * 3     # 换方向后这一趟放宽些，能扫回另一侧
            go_left = not dir_right
        elif mode == 1:
            go_left = True
        elif mode == 2:
            go_left = False
        else:
            # 左侧已压线 = 车头偏右 = 往左转修正
            if PID_ALIGN_FLIP == 1:
                go_left = not l
            else:
                go_left = l
        d = wheel_dist()
        turned = turned + math.fabs(d - last_d)
        last_d = d
        if turned >= limit:
            break
        if go_left:
            _spin(-v, v)
        else:
            _spin(v, -v)
    if PID_TRACE_ANALOG == 1:
        trace_refresh()
    refresh_level()
    if mode == 1:
        ok = line_on(1)
    elif mode == 2:
        ok = line_on(7)
    else:
        ok = line_on(1) and line_on(7)
    speed_control(0, 0)
    rcu.SetWaitForTime(0.05)
    if not ok:
        _stall_beep()
    return ok
`],

            // ================= 路口停 / 直行 =================
            [B.junction, `def run_straight_bmz(speed, bmp):
    # 纯直行 bmp 个编码值（不巡线）；bmp 带符号：正前进、负后退
    # 带停滞保护：编码值连续 PID_GO_TIMEOUT 秒没增长 -> 双短声并退出
    if bmp == 0 or speed == 0:
        return
    ensure_dir()
    volt_update()
    sign = 1 if bmp > 0 else -1
    v = sign * dead_zone(abs(speed))
    motor.SetMotorCode(PID_MOTOR_L)
    motor.SetMotorCode(PID_MOTOR_R)
    last_dist = 0.0
    t0 = now_s()
    while wheel_dist() < math.fabs(bmp):
        speed_control(v, v)
        if PID_GO_TIMEOUT > 0:
            d = wheel_dist()
            if d > last_dist:
                last_dist = d
                t0 = now_s()
            elif now_s() - t0 > PID_GO_TIMEOUT:
                _stall_beep()
                break
    speed_control(0, 0)
    rcu.SetWaitForTime(0.1)

def xunxian_stop_junction(speed, jtype, adjust=0, align=0):
    # 巡线，遇到 jtype 路口后停车
    #   jtype : 1 左路口 / 2 右路口 / 3 T字路口
    #           4 左路口冲出+左转 / 5 右路口冲出+右转
    #           6 T字路口冲出+左转 / 7 T字路口冲出+右转
    #   adjust: 停稳（并对齐）后笔直微调（正前进、负后退），默认 0 = 不微调
    #   align : 0 不需要 / 1 左对齐 / 2 右对齐 / 3 两侧都对齐
    #   4~7：停稳（并对齐、微调）后，先直行冲出 PID_OUT_BMP 个编码值（「初始化」积木里设），
    #         再原地左转 / 右转，直到中间一路压上支线（等同「转到线」）
    global _junc_stop
    if speed <= 0:
        return
    jtype = int(jtype)
    if jtype < 1 or jtype > 7:
        return
    base = jtype
    if base > 5:
        base = 3                 # 6 / 7 -> T字路口(3)
    elif base > 3:
        base = base - 3          # 4 -> 左路口(1)，5 -> 右路口(2)
    align = int(align)
    if align < 0 or align > 3:
        align = 0
    ensure_dir()
    volt_update()
    pid_reset()
    # 连着两块选同一种路口：上一块就停在这个路口上，先巡线开出去
    if PID_JUNC_LEAVE == 1 and _junc_stop == jtype:
        if _junc_leave(base, speed):
            pid_reset()
    _junc_stop = 0
    # 累计命中 PID_JUNC_HOLD 拍才算真路口；漏一拍只减 1 不清零（抗模拟值抖动）
    hold = 0
    last_dist = wheel_dist()
    t0 = now_s()
    while True:
        xunxian_once(speed)
        if junction_detect(base):
            hold = hold + 1
            if hold >= PID_JUNC_HOLD:
                junc_quiet_set()
                break
        elif hold > 0:
            hold = hold - 1
        if PID_GO_TIMEOUT > 0:
            d = wheel_dist()
            if d > last_dist:
                last_dist = d
                t0 = now_s()
            elif now_s() - t0 > PID_GO_TIMEOUT:
                _stall_beep()
                speed_control(0, 0)
                _junc_stop = 0
                return
    # 确认路口的那一拍：立刻停车 + 短鸣一声
    if PID_JUNC_BEEP == 1:
        speed_control(0, 0)
        _junc_beep()
    if PID_BRAKE == 1:
        speed_control(-20, -20)
        rcu.SetWaitForTime(0.03)
    speed_control(0, 0)
    if PID_JUNC_BEEP == 1:
        rcu.SetWaitForTime(speed * PID_STOP_SETTLE)
    else:
        # 老行为：停稳时鸣笛，鸣笛时长就是溜停时长
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(speed * PID_STOP_SETTLE)
        rcu.SetInBeep(0)
    if align != 0:
        # 停稳之后先摆正车身，再走距离微调
        align_line(align, 0, 0)
    if adjust != 0:
        run_straight_bmz(speed, adjust)
        speed_control(0, 0)
        rcu.SetWaitForTime(0.1)
    if jtype >= 4:
        # 冲出：笔直开过路口（距离 = 「初始化」积木里的冲出距离，编码值）
        if PID_OUT_BMP > 0:
            run_straight_bmz(speed, PID_OUT_BMP)
            speed_control(0, 0)
            rcu.SetWaitForTime(0.1)
        # 左转 / 右转：原地转到支线（中间一路压线就停）
        if jtype == 4 or jtype == 6:
            turn_left_line()
        else:
            turn_right_line()
    _junc_stop = jtype
`],

            // ================= 巡线距离 =================
            [B.xdistance, `def xunxian_distance(speed, bmp):
    # 巡线走 bmp 个编码值（只取绝对值）；速度只支持正数
    # 带匀加匀减（ramp）和停滞保护
    target = math.fabs(bmp)
    if target == 0 or speed <= 0:
        return
    ensure_dir()
    volt_update()
    pid_reset()
    motor.SetMotorCode(PID_MOTOR_L)
    motor.SetMotorCode(PID_MOTOR_R)
    cur = 0.0
    last_dist = wheel_dist()
    t0 = now_s()
    while True:
        d = wheel_dist()
        if d >= target:
            break
        step = d - last_dist
        last_dist = d
        if PID_GO_TIMEOUT > 0:
            if step > 0:
                t0 = now_s()
            elif now_s() - t0 > PID_GO_TIMEOUT:
                _stall_beep()
                break
        cur = ramp(cur, speed, target - d, step)
        xunxian_once(cur)
    motor.SetMotorStop(PID_MOTOR_L)
    motor.SetMotorStop(PID_MOTOR_R)
    rcu.SetWaitForTime(0.1)
`],

            // ================= 转到线 =================
            [B.turnline | B.junction, `def wait_on_line(ch):
    # 原地转，直到第 ch 路压线；返回 True = 等到了，False = 保险丝烧了
    n = 0
    while True:
        if PID_TRACE_ANALOG == 1:
            trace_refresh()
        refresh_level()
        if line_on(ch):
            return True
        n = n + 1
        if n > PID_TURN_MAX:
            return False

def turn_left_line():
    # 左轮后退 + 右轮前进 -> 车身左转；线从最左侧扫入：ch1 -> ch4
    ensure_dir()
    volt_update()
    v = math.fabs(PID_TURN_SPEED)
    speed_control(dead_zone(-v), dead_zone(v))
    if wait_on_line(1):
        wait_on_line(4)
    speed_control(0, 0)
    rcu.SetWaitForTime(0.1)

def turn_right_line():
    # 左轮前进 + 右轮后退 -> 车身右转；线从最右侧扫入：ch7 -> ch4
    ensure_dir()
    volt_update()
    v = math.fabs(PID_TURN_SPEED)
    speed_control(dead_zone(v), dead_zone(-v))
    if wait_on_line(7):
        wait_on_line(4)
    speed_control(0, 0)
    rcu.SetWaitForTime(0.1)
`],

            // ================= 走距离 =================
            [B.gostraight, `_go_stalled = False      # 上一次「走距离」是不是因为停滞保护提前退出

def go_stalled():
    # 上一次「走距离」有没有卡住被强制结束（True = 没走到位）
    return _go_stalled

def go_straight(sp, bmp):
    # 走直线：编码器差分同步，走满 bmp 个编码值
    #   sp > 0 前进，sp < 0 后退；bmp 只取绝对值
    # 带匀加匀减 + 停滞保护
    global _go_stalled
    target = math.fabs(bmp)
    if target == 0 or sp == 0:
        return
    ensure_dir()
    sign = 1 if sp > 0 else -1
    sp = math.fabs(sp)
    volt_update()
    motor.SetMotorCode(PID_MOTOR_L)
    motor.SetMotorCode(PID_MOTOR_R)
    _go_stalled = False
    last_dist = wheel_dist()
    t0 = now_s()
    cur = 0.0
    while True:
        d = wheel_dist()
        if d >= target:
            break
        step = d - last_dist
        last_dist = d
        if PID_GO_TIMEOUT > 0:
            if step > 0:
                t0 = now_s()
            elif now_s() - t0 > PID_GO_TIMEOUT:
                _go_stalled = True
                _stall_beep()
                break
        cur = ramp(cur, sp, target - d, step)
        left = math.fabs(motor.GetMotorCode(PID_MOTOR_L))
        right = math.fabs(motor.GetMotorCode(PID_MOTOR_R))
        diff = left - right
        left_speed = cur - diff * 0.3
        right_speed = cur + diff * 0.3
        left_speed = max(0, min(cur * 1.2, left_speed))
        right_speed = max(0, min(cur * 1.2, right_speed))
        # sign 只在这里乘上去：同步逻辑全用正数算，最后整体翻方向
        speed_control(dead_zone(sign * left_speed), dead_zone(sign * right_speed))
    motor.SetMotorStop(PID_MOTOR_L)
    motor.SetMotorStop(PID_MOTOR_R)
    rcu.SetWaitForTime(0.1)
`],

            // ================= 转编码值 / 转角度 =================
            [B.turnbmz | B.turnangle, `def turn_bmz(spl, spr, bmp):
    # 左右轮以不同速度转，任意一轮走满 bmp 个编码值就停
    #   spl / spr 可带符号（负 = 反转）；bmp 只取绝对值
    # 带匀减速：高速转小角度不会冲到停不下来
    target = math.fabs(bmp)
    if target == 0 or (spl == 0 and spr == 0):
        return
    ensure_dir()
    volt_update()
    motor.SetMotorCode(PID_MOTOR_L)
    motor.SetMotorCode(PID_MOTOR_R)
    prev1 = 0.0
    prev2 = 0.0
    while True:
        c1 = math.fabs(motor.GetMotorCode(PID_MOTOR_L))
        c2 = math.fabs(motor.GetMotorCode(PID_MOTOR_R))
        gone = c1 if c1 > c2 else c2
        if gone > target:
            break
        step = gone - (prev1 if prev1 > prev2 else prev2)
        prev1 = c1
        prev2 = c2
        remain = target - gone
        sl = ramp(spl, spl, remain, step)
        sr = ramp(spr, spr, remain, step)
        # 两轮等速反向（原地转）时强制等幅：ramp 两次调用之间可能因实测值不同
        # 差出一点，导致原地转变成边转边平移
        if spl == -spr:
            m = math.fabs(sl)
            if math.fabs(sr) > m:
                m = math.fabs(sr)
            sl = m if spl > 0 else -m
            sr = m if spr > 0 else -m
        speed_control(dead_zone(sl), dead_zone(sr))
    motor.SetMotorStop(PID_MOTOR_L)
    motor.SetMotorStop(PID_MOTOR_R)
    rcu.SetWaitForTime(0.1)

def turn_counts(angle, mode):
    # 车体转角（度）-> 驱动轮要走的编码值（开环，不用陀螺仪）
    #   双轮转（绕车身中心）：编码值 = θ·B·CPR/(360·D)
    #   单轮转（绕另一只轮）：编码值 = θ·B·CPR/(180·D)，正好两倍
    a = math.fabs(angle)
    if a > 180.0:
        a = 180.0
    r = PID_WHEEL_B / 2.0
    if mode == 1 or mode == 2:
        r = PID_WHEEL_B
    if PID_WHEEL_D <= 0.1 or r <= 0.0:
        return 0
    arc = a * math.pi / 180.0 * r
    n = arc / (math.pi * PID_WHEEL_D) * PID_ENC_CPR
    n = n * PID_TURN_TRIM
    if n < 0.0:
        return 0
    return int(n + 0.5)

def turn_angle(angle, mode, speed=0):
    # 正数 = 右转（顺时针，从上往下看），负数 = 左转；范围 -180 ~ +180
    #   mode 0 双轮转 / 1 左单轮转（绕右轮）/ 2 右单轮转（绕左轮）
    a = float(angle)
    if a > 180.0:
        a = 180.0
    if a < -180.0:
        a = -180.0
    n = turn_counts(a, mode)
    if n <= 0:
        return
    sp = PID_TURN_SP
    if speed > 0:
        sp = speed
    if n < PID_TURN_SLOW:
        # 短转：按目标编码值降速，别一脚油门冲过头
        sp2 = n * 0.5
        if sp2 < PID_STOP_V:
            sp2 = PID_STOP_V
        if sp2 < sp:
            sp = sp2
    if sp < PID_STOP_V:
        sp = PID_STOP_V
    if sp > 100.0:
        sp = 100.0
    right = a >= 0
    if mode == 1:
        # 左单轮：右转 = 左轮正转；左转 = 左轮反转
        if right:
            turn_bmz(sp, 0, n)
        else:
            turn_bmz(-sp, 0, n)
    elif mode == 2:
        # 右单轮：右转 = 右轮反转；左转 = 右轮正转
        if right:
            turn_bmz(0, -sp, n)
        else:
            turn_bmz(0, sp, n)
    else:
        # 双轮：原地反向转
        if right:
            turn_bmz(sp, -sp, n)
        else:
            turn_bmz(-sp, sp, n)
`],
        ];

        const buildCore = function (mask) {
            let out = [];
            for (let i = 0; i < CORE_PARTS.length; i++) {
                if (CORE_PARTS[i][0] & mask) {
                    out.push(CORE_PARTS[i][1]);
                }
            }
            return out.join("\n");
        };

        // 本次生成用到了哪些积木：在 functionNames_ 上挂 getter，
        // 等平台 finish() 真正取值时再按需拼底层（那时所有积木都生成完了）
        let coreState = null;
        const useCore = function (name) {
            const Py = ScratchBlocks.Python;
            if (!coreState || coreState.fn !== Py.functionNames_) {
                coreState = { fn: Py.functionNames_, mask: 0 };
                Object.defineProperty(Py.functionNames_, "C6巡线_底层", {
                    configurable: true,
                    enumerable: true,
                    get: function () {
                        return buildCore(coreState.mask);
                    },
                });
            }
            coreState.mask |= B[name] || 0;
        };

        const importAll = function () {
            ScratchBlocks.Python.Import("rcu");
            ScratchBlocks.Python.Import("math");
            ScratchBlocks.Python.Import("motor");
            ScratchBlocks.Python.Import("trace");
        };

        return {
            Python: {
                // 1. 初始化：设定巡线颜色 + 填冲出距离(编码值) + 填左右轮距离(厘米) + 设左马达反向 + 读电压 + 清 PID 状态
                block_init: function (block) {
                    importAll();
                    let line_color = block.getFieldValue("line_color");
                    // 空输入兜底默认值（旧作品里的积木可能还没有新加的输入框）
                    let wheelbase = ScratchBlocks.Python.valueToCode(block, "wheelbase", 16) || "16";
                    let out_bmp = ScratchBlocks.Python.valueToCode(block, "out_bmp", 16) || "150";
                    useCore("init");
                    return `init_line(${line_color}, ${out_bmp}, ${wheelbase})\r\n`;
                },

                // 2. 设置 PID 参数（可选）
                block_pidset: function (block) {
                    importAll();
                    let kp = ScratchBlocks.Python.valueToCode(block, "kp", 16);
                    let ki = ScratchBlocks.Python.valueToCode(block, "ki", 16);
                    let kd = ScratchBlocks.Python.valueToCode(block, "kd", 16);
                    useCore("pidset");
                    return `set_pid_override(${kp}, ${ki}, ${kd})\r\n`;
                },

                // 3. 巡线遇路口停
                block_junction: function (block) {
                    importAll();
                    let speed = ScratchBlocks.Python.valueToCode(block, "speed", 16);
                    let jtype = block.getFieldValue("jtype");
                    let adjust = ScratchBlocks.Python.valueToCode(block, "adjust", 16) || "0";
                    let align = block.getFieldValue("align");
                    useCore("junction");
                    return `xunxian_stop_junction(${speed}, ${jtype}, ${adjust}, ${align})\r\n`;
                },

                // 4. 巡线距离
                block_xdistance: function (block) {
                    importAll();
                    let speed = ScratchBlocks.Python.valueToCode(block, "speed", 16);
                    let bmp = ScratchBlocks.Python.valueToCode(block, "bmp", 16);
                    useCore("xdistance");
                    return `xunxian_distance(${speed}, ${bmp})\r\n`;
                },

                // 5. 左 / 右 转到线
                block_turnline: function (block) {
                    importAll();
                    let dir = block.getFieldValue("dir");
                    useCore("turnline");
                    if (dir === "1") {
                        return `turn_left_line()\r\n`;
                    }
                    return `turn_right_line()\r\n`;
                },

                // 6. 走距离
                block_gostraight: function (block) {
                    importAll();
                    let sp = ScratchBlocks.Python.valueToCode(block, "sp", 16);
                    let bmp = ScratchBlocks.Python.valueToCode(block, "bmp", 16);
                    useCore("gostraight");
                    return `go_straight(${sp}, ${bmp})\r\n`;
                },

                // 7. 转编码值
                block_turnbmz: function (block) {
                    importAll();
                    let spl = ScratchBlocks.Python.valueToCode(block, "spl", 16);
                    let spr = ScratchBlocks.Python.valueToCode(block, "spr", 16);
                    let bmp = ScratchBlocks.Python.valueToCode(block, "bmp", 16);
                    useCore("turnbmz");
                    return `turn_bmz(${spl}, ${spr}, ${bmp})\r\n`;
                },

                // 8. 转角度（正数 = 右转，负数 = 左转；积木文案已直接标注）
                block_turnangle: function (block) {
                    importAll();
                    let angle = ScratchBlocks.Python.valueToCode(block, "angle", 16);
                    let mode = block.getFieldValue("turn_mode");
                    useCore("turnangle");
                    return `turn_angle(${angle}, ${mode})\r\n`;
                },

                // 9. 车身对齐
                block_align: function (block) {
                    importAll();
                    let mode = block.getFieldValue("align_mode");
                    useCore("align");
                    return `align_line(${mode})\r\n`;
                },
            },
        };
    }

    getInfo() {
        return {
            id: "C6XunXian0001",
            name: "C6 PID巡线",
            color1: "#0ea5e9",
            color2: "#0284c7",
            color3: "#0369a1",
            blockIconURI:
                (this.imgs && this.imgs.blockIcon && this.imgs.blockIcon["C6"]) ||
                "",
            menuIconURI:
                (this.imgs && this.imgs.menuIcon && this.imgs.menuIcon["C6"]) ||
                "",
            supportDevice: ["C6"],
            blocks: [
                {
                    opcode: "block_init",
                    blockType: "command",
                    text: "初始化 巡线颜色 [line_color] 冲出距离 [out_bmp] 编码值 左右轮距离 [wheelbase] 厘米",
                    arguments: {
                        line_color: {
                            type: "string",
                            menu: "menu_line_color",
                            defaultValue: "1",
                        },
                        out_bmp: {
                            type: "number",
                            defaultValue: "150",
                        },
                        wheelbase: {
                            type: "number",
                            defaultValue: "16",
                        },
                    },
                },
                {
                    opcode: "block_pidset",
                    blockType: "command",
                    text: "设置PID Kp [kp] Ki [ki] Kd [kd]",
                    arguments: {
                        kp: {
                            type: "number",
                            defaultValue: "0.3",
                        },
                        ki: {
                            type: "number",
                            defaultValue: "0",
                        },
                        kd: {
                            type: "number",
                            defaultValue: "1.6",
                        },
                    },
                },
                {
                    opcode: "block_junction",
                    blockType: "command",
                    text: "巡线遇路口停 速度 [speed] 路口类型 [jtype] 调整编码值 [adjust] 是否对齐 [align]",
                    arguments: {
                        speed: {
                            type: "number",
                            defaultValue: "50",
                        },
                        jtype: {
                            type: "string",
                            menu: "menu_junction",
                            defaultValue: "1",
                        },
                        adjust: {
                            type: "number",
                            defaultValue: "0",
                        },
                        align: {
                            type: "string",
                            menu: "menu_junction_align",
                            defaultValue: "0",
                        },
                    },
                },
                {
                    opcode: "block_xdistance",
                    blockType: "command",
                    text: "巡线距离 速度 [speed] 编码值 [bmp]",
                    arguments: {
                        speed: {
                            type: "number",
                            defaultValue: "50",
                        },
                        bmp: {
                            type: "number",
                            defaultValue: "1000",
                        },
                    },
                },
                {
                    opcode: "block_turnline",
                    blockType: "command",
                    text: "[dir] 转到线",
                    arguments: {
                        dir: {
                            type: "string",
                            menu: "menu_dir",
                            defaultValue: "1",
                        },
                    },
                },
                {
                    opcode: "block_gostraight",
                    blockType: "command",
                    text: "走距离 速度 [sp] 编码值 [bmp]",
                    arguments: {
                        sp: {
                            type: "number",
                            defaultValue: "50",
                        },
                        bmp: {
                            type: "number",
                            defaultValue: "1000",
                        },
                    },
                },
                {
                    opcode: "block_turnbmz",
                    blockType: "command",
                    text: "转编码值 左轮速度 [spl] 右轮速度 [spr] 编码值 [bmp]",
                    arguments: {
                        spl: {
                            type: "number",
                            defaultValue: "50",
                        },
                        spr: {
                            type: "number",
                            defaultValue: "-50",
                        },
                        bmp: {
                            type: "number",
                            defaultValue: "500",
                        },
                    },
                },
                {
                    opcode: "block_turnangle",
                    blockType: "command",
                    text: "转角度 [angle] 度（正数 = 右转，负数 = 左转） 模式 [turn_mode]",
                    arguments: {
                        angle: {
                            type: "number",
                            defaultValue: "90",
                        },
                        turn_mode: {
                            type: "string",
                            menu: "menu_turn_mode",
                            defaultValue: "0",
                        },
                    },
                },
                {
                    opcode: "block_align",
                    blockType: "command",
                    text: "车身对齐 [align_mode]",
                    arguments: {
                        align_mode: {
                            type: "string",
                            menu: "menu_align",
                            defaultValue: "3",
                        },
                    },
                },
            ],
            menus: {
                menu_line_color: "menu_line_color",
                menu_junction: "menu_junction",
                menu_junction_align: "menu_junction_align",
                menu_dir: "menu_dir",
                menu_align: "menu_align",
                menu_turn_mode: "menu_turn_mode",
            },
        };
    }

    menu_line_color() {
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

    menu_junction() {
        return [
            {
                text: "左路口",
                value: "1",
            },
            {
                text: "右路口",
                value: "2",
            },
            {
                text: "T字路口",
                value: "3",
            },
            {
                text: "左路口冲出+左转",
                value: "4",
            },
            {
                text: "右路口冲出+右转",
                value: "5",
            },
            {
                text: "T字路口冲出+左转",
                value: "6",
            },
            {
                text: "T字路口冲出+右转",
                value: "7",
            },
        ];
    }

    menu_junction_align() {
        return [
            {
                text: "不需要",
                value: "0",
            },
            {
                text: "左对齐",
                value: "1",
            },
            {
                text: "右对齐",
                value: "2",
            },
            {
                text: "两侧都对齐",
                value: "3",
            },
        ];
    }

    menu_dir() {
        return [
            {
                text: "左",
                value: "1",
            },
            {
                text: "右",
                value: "2",
            },
        ];
    }

    menu_align() {
        return [
            {
                text: "两侧都压线（最正）",
                value: "3",
            },
            {
                text: "只对左边",
                value: "1",
            },
            {
                text: "只对右边",
                value: "2",
            },
        ];
    }

    menu_turn_mode() {
        return [
            {
                text: "双轮转",
                value: "0",
            },
            {
                text: "左单轮转",
                value: "1",
            },
            {
                text: "右单轮转",
                value: "2",
            },
        ];
    }

    block_init(args) {}
    block_pidset(args) {}
    block_junction(args) {}
    block_xdistance(args) {}
    block_turnline(args) {}
    block_gostraight(args) {}
    block_turnbmz(args) {}
    block_turnangle(args) {}
    block_align(args) {}
}

(function () {
    return {
        C6XunXian0001: C6XunXian0001Block,
    };
})();
