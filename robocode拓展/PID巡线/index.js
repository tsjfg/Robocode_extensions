const { ArgumentType, BlockType, ScratchBlocks, formatMessage, send } =
    window.Scratch;

/**
 * PID巡线 扩展
 * 结构完全参照「舵机狗」扩展：
 *   - _generateCode() 返回 { Python: { opcode: fn } }
 *   - 用 ScratchBlocks.Python.Import("模块") 引入 rcu / math / motor / sensor / trace
 *   - 用 ScratchBlocks.Python.functionNames_[名字] = "def ..." 注入底层函数（字典，重复注入只保留一份）
 *   - 用 ScratchBlocks.Python.valueToCode(block, "参数", 16) 取输入
 *   - 用 block.getFieldValue("下拉名") 取下拉菜单
 */
class PIDXunXian0001E6E7M6Block {
    constructor(runtime) {
        /**
         * The runtime instantiating this block package.
         * @type {Runtime}
         */
        this.runtime = runtime;
    }

    static _generateCode() {
        /**
         * 巡线底层：整段注入到生成代码的定义区。
         * 只要有一个积木被使用，这份底层就会被写进程序里（字典去重，不会重复）。
         */
        const CORE = `# ============================================================
#  PID 巡线底层   —— 由「PID巡线」扩展自动生成
#
#  传感器安装：车头朝前，从车的左侧到右侧依次编号
#      4 光电 (E007 = 4) ： P1 P2 P3 P4
#           巡线  -> 差值法：误差 = 光值(P3) - 光值(P2)
#                    示教数据可用 -> 误差归一化到 ±100（黑白线同号）
#                    示教数据不可用（没学过 / 混用不同款光电被剔除）
#                                 -> 二值差 ×100（每路用自己控制器里的阈值）
#                    两种都是 ±100 量纲，所以 4 光电一律用「循迹卡」那组增益
#           压线  -> 学过 -> 按光值判（免疫数字量极性差异）
#                    没学过 -> sensor.GetLightSensorData(i) != line_color()
#      循迹卡 (E007 = 7) ： 插在 P1 端口，通道 1~7
#           巡线  -> 重心法：权重 [-3,-2,-1,0,+1,+2,+3]，error 归一化到 ±100
#           压线  -> trace.GetTraceV2I2CState(P1端口, i) == trace_level()
#
#  巡线颜色由积木「初始化 巡线颜色」调用 set_line_color(0/1) 设定：
#      0 = 白线，1 = 黑线。底层统一用 line_color() 读取。
#
#  PID 参数（Kp / Ki / Kd）默认写死在下面的六组参数表里，
#  运行时按 E005（电机类型）× E007（阵列类型）自动选用其中一组；
#  如果程序里用了「设置PID Kp Ki Kd」积木，就改用积木里填的那一组值。
#
#  对照官方平台补上的四件事（原来是开环/裸 PID，现在和官方底层对齐）：
#    1) 电池电压补偿：speed_control() 乘 PID_VOLT_K = 基准电压/实测电压
#    2) 匀加速 / 匀减速：ramp()，走距离 / 巡线距离 / 转编码值都走它
#       （减速用官方 go_bmp.c 同款线性律，见 ramp() 上方说明）
#    3) 4 光电视教 + 脱线检测 + 误差归一化（官方「场地学习」的轻量版）
#    4) 巡线卡死保护 + 停车溜停按速度算（可选反相制动）
# ============================================================

# ------- 地址定义 -------
#   这几个都在控制器的「数据修改」页填，程序里不用改：
#       E004 轮胎类型   E005 电机类型   E006 冲出编码值   E007 阵列类型
#       E008 轮距(mm)  E017 轮径(mm)（可选，填了就盖掉 E004 的选表结果）
#   「初始化」积木会往 E008（轮距 mm）/ E017（轮径 mm）写一份（E016 同值镜像兼容旧版），
#   给「数据测试」扩展的「显示角度」用，两边共用一套几何参数。
PID_TIRE_ADDR  = 4       # E004：轮胎类型（E017 没填时才用它查表）
PID_TIRE_SMALL = 1       #   1 = 小轮胎 JMC-JM-0209「6525」Φ65 -> 6.5cm
PID_TIRE_BIG   = 2       #   2 = 大轮胎 JMC-JM-0242「7020」Φ70 -> 7.0cm
                         #   0 / 没填 -> 按小轮胎算
PID_MOTOR_ADDR = 5       # E005：马达类型
PID_MOTOR_WR   = 1       #   1 = 白红电机 BE-3582（200rpm，360 编码/圈，堵转 3.0kgf.cm / 2A）
PID_MOTOR_GR   = 2       #   2 = 灰红电机 BE-9523（200rpm，2048 编码/圈，堵转 5.0kgf.cm / 5A）
PID_MOTOR_SM   = 3       #   3 = 红色小型电机 BE-3579（160rpm，360 编码/圈，堵转 3.5kgf.cm / 1.5A）
PID_MODE_ADDR  = 7       # E007：巡线阵列类型
PID_MODE_4     = 4       #   4 = 4 光电巡线
PID_MODE_TRACE = 7       #   7 = 循迹卡巡线
PID_FORCE_MODE = 0       # 0 = 按 E007 自动判断；4 = 强制 4 光电；7 = 强制循迹卡
PID_OUT_ADDR   = 6       # E006：小车冲出路口的编码值（「+冲出」用）

# ------- PID 参数表：六组，下标 = 电机序号 * 2 + 阵列序号 -------
#     [0] 白红 + 4 光电      [1] 白红 + 循迹卡
#     [2] 灰红 + 4 光电      [3] 灰红 + 循迹卡
#     [4] 小型 + 4 光电      [5] 小型 + 循迹卡
#
#  4 光电走「差值法」：误差 = 光值(P3) - 光值(P2)，直接用原始模拟光值，
#      量纲是几百~几千，所以 Kp / Kd 很小（0.0x 级）
#      线在左（P2 更黑）-> 光值(P2) 更小 -> 误差为正
#      修正量 = 误差*Kp + 积分*Ki + (误差-上次误差)*Kd
#      黑线： 左轮 = 速度 - 修正量    右轮 = 速度 + 修正量
#      白线： 左右对调（白线压线处光值变高，误差符号整体反相）
#  循迹卡走「重心法」：误差已归一化到 ±100，量纲小，所以 Kp / Kd 是 1 附近
#      实测：白红电机 Kp=0.8 / Ki=0 / Kd=1.6 刚好；
#            灰红电机同样参数摇摆明显 -> Kp 减半，Kd 不变（阻尼比更高，正好压摇摆）
#
#  ★ 红色小型电机（E005=3）为什么先沿用白红那一组：
#      它的编码器也是 360/圈（和白红一样），只是空载转速低 20%（160 vs 200rpm）。
#      PID 增益是按「误差 -> 速度」的比例算的，不直接吃转速；
#      转速低只影响同样的速度值跑得慢一点，不影响增益该取多大。
#      所以先给一组和白红相同的值，跑起来是安全的 —— 最差也就是「手感和白红一样」。
#      实测觉得偏软/偏硬，就单独调 [4] / [5] 这两格，不会影响白红和灰红。
#
#  ★ 4 光电一旦用「示教 4光电」积木两步学习过（压线 + 底色），
#    巡线误差会归一化到 ±100，和循迹卡同量纲 —— 此时增益自动换用
#    同一电机的循迹卡那组（[0]->[1]，[2]->[3]，[4]->[5]），见 apply_param()。
#    所以示教之后调 4 光电的 PID，改的是循迹卡那一列。
#
#  这两组量纲完全不同，所以必须分开存；三种电机增益不同，再分一层。
PID_KP_TAB = [0.015, 0.80, 0.010, 0.40, 0.015, 0.80]
PID_KI_TAB = [0.000, 0.00, 0.000, 0.00, 0.000, 0.00]
PID_KD_TAB = [0.030, 1.60, 0.030, 1.60, 0.030, 1.60]

# ------- 手动覆盖参数：由积木「设置PID Kp Ki Kd」写入 -------
#   积木没用 -> [0] 保持 0 -> 按 E005 × E007 用上面六组默认表
#   积木用了 -> [0] = 1    -> 直接用积木里填的 Kp / Ki / Kd（六组表暂时失效）
#   想回到默认表：把那个积木删掉即可
#
#  ★ 为什么用 list 存、还要配一个 set 函数：
#    积木生成的赋值语句，落点是「主程序区」。如果主程序被平台包进函数里，
#    那么 PID_KP_SET = 0.8 只是个局部变量，底层函数读到的还是全局的 0.0
#    —— 现象就是「积木填了参数，实际一点没生效」。
#    list 是可变对象，在函数里改它的元素不需要 global 声明，一定写到同一份数据上。
#    所以积木改成调用 set_pid_override()，由它去改 list，作用域问题彻底消失。
PID_SET_CFG = [0, 0.0, 0.0, 0.0]   # [0]=是否启用  [1]=Kp  [2]=Ki  [3]=Kd

def set_pid_override(kp, ki, kd):
    # 「设置PID Kp Ki Kd」积木调用这个函数
    # float() 是保险：万一生成器把输入当字符串传进来，也不会在后面乘法时报错
    PID_SET_CFG[0] = 1
    PID_SET_CFG[1] = float(kp)
    PID_SET_CFG[2] = float(ki)
    PID_SET_CFG[3] = float(kd)

def clear_pid_override():
    # 想回到六组默认表：程序里调用一次这个函数即可（或删掉设置积木）
    PID_SET_CFG[0] = 0

# ------- 当前生效值：Kp / Ki / Kd 由 apply_param() 按 E005 + E007 装载 -------
PID_KP   = PID_KP_TAB[0]
PID_KI   = PID_KI_TAB[0]
PID_KD   = PID_KD_TAB[0]
PID_BASE = 50            # 巡线基础速度缺省值（积木里传了速度就以积木为准，apply_param 不改它）

PID_DEADZONE   = 0       # 电机死区（速度单位 0~100），实测后填
PID_MAX_OUT    = 60      # 差速限幅（±）
PID_MIN_SUM    = 30      # 黑度总和下限，低于此值（即一路都没压线）判为脱线
PID_SIGN_TH    = 3       # 误差超过此值才记录方向（抗噪）
PID_I4_LIMIT   = 20000   # 4 光电未归一化时的积分限幅（光值单位），防止积分饱和
PID_I_N_LIMIT  = 1000    # 归一化后（±100 量纲）的积分限幅，和循迹卡一致
PID_TURN_MAX   = 10000   # 「转到线」等线的保险丝（次），防止找不到线时原地转到天荒地老
PID_TRACE_PORT = 1       # 循迹卡插在哪个端口（P1~P8）

# ------- 虚线 / 断线缺口容错（25mm 线段 + 25mm 间隔这种虚线）-------
#  虚线每一段间隔都会「整排读不到线」。老行为是一丢线就沿最后方向满舵找线 ->
#  车在虚线上左右乱甩，几段之后直接甩出赛道。
#  这里在丢线的最初一段距离内按「缺口」处理：两轮同速直行等线，
#  超过 PID_GAP_MM 还没重新压到线，才交回老行为（满舵找线）。
#  ★ 只在「线本来就在正中」时容错：丢线前 PID_GAP_NEAR_MM 内还见过
#    |误差| <= PID_GAP_SMALL，才认为是虚线缺口；弯道里线是从侧面滑出去的
#    （误差一直很大、很久没见过正中），直接走老行为，避免在弯道冲过头。
PID_GAP_EN   = 1        # 1 = 开启虚线缺口容错；0 = 老行为（一丢线就满舵找线）
PID_GAP_MM   = 40.0     # 允许的断线长度（mm）：不超过它按「直行等线」处理（25mm 间隔留 15mm 余量）
PID_GAP_SMALL   = 50.0  # 循迹卡：误差小于它算「线在正中」（25mm 线两路压线，误差步进 16.5，偏 16mm 时 49.5）
PID_GAP_SMALL_4 = 55.0  # 4 光电：误差小于它算「线在正中」（25mm 宽线时 3mm 偏移就有 ~50）
PID_GAP_NEAR_MM = 25.0  # 丢线前这么多毫米内还见过「线在正中」才按缺口处理
                        #   （弯道里线是从侧面滑出去的，误差会一直很大，不会误走缺口）
PID_GAP_T    = 0.5      # 时间兜底（秒）：编码值不增长（堵转 / 编码器没接）也不会一直直行
PID_GAP_SEE  = 150.0    # 循迹卡：黑度总和低于它继续按缺口处理（虚线边缘的残影不算重新压线）
PID_GAP_SOFT_MM  = 12.0 # 重新压线后的「软修正」距离（mm）：这段里误差限幅、不算 D
PID_GAP_SOFT_ERR = 30.0 # 软修正的误差限幅（±）：虚线边缘歪着压上来时先轻轻纠，别满舵甩
PID_GAP_TURN_ERR = 75.0 # 循迹卡：丢线前误差超过它 = 线从阵列边缘滑出去（直角弯/急弯），不按缺口处理
# ------- 锐角弯（出线方向 105~150°）：出线斜着扫过阵列 -------
PID_WIDE_N      = 5     # 宽图案：同时压线路数达到它 = 出线斜着扫过阵列
PID_WIDE_T      = 0.6   # 宽图案记忆时间（秒）：这段时间内整排丢线按拐角脱线处理
PID_CORNER_ERR  = 15.0  # 宽图案重心偏差超过它才算偏向一侧（记下拐角方向）
PID_CORNER_SP_ERR = 20.0 # 宽图案重心偏差超过它才启动拐角降速（横线/T 路口重心居中，不降速）
PID_CORNER_SP   = 20    # 拐角降速：确认拐角后 CORNER_T 秒内的基础速度上限
PID_CORNER_T    = 0.4   # 拐角降速保持时间（秒）
PID_PIVOT_SP    = 30    # 拐角脱线：原地转找线的轮速
PID_PIVOT_CTR   = 10.0  # 原地转时线回到中间（|误差| <= 它 且 压线量 >= PID_GAP_SEE）交回 PID
PID_PIVOT_MIN   = 0.05  # 原地转至少转这么久才允许按居中退出（秒）
PID_PIVOT_ANG   = 210.0 # 原地转最多转多少度（兜底）
PID_PIVOT_MAX   = 1.2   # 原地转最长时间（秒，兜底）

# ------- 虚线模式：自动降低增益（检测到缺口后自动进入，走完虚线自动退出）-------
#  虚线是「一段有反馈、一段没反馈」的间歇控制，增益和阻尼要按缺口占空比重新配：
#  原增益在实线上正好，放到虚线上会过冲 -> 歪着压上下一段 -> 边缘残影再一推就甩出去。
#  这里检测到缺口（gap_wait 生效）后自动把 Kp / Kd 乘上缩放系数，保持 PID_DASH_HOLD_MM，
#  离开虚线（这么久没再遇到缺口）自动恢复原增益。
#  ★ 只在虚线模式下缩放，实线 / 弯道 / 路口行为完全不变。
PID_DASH_HOLD_MM      = 70.0   # 虚线模式保持距离（mm）：最后一次缺口之后这么久没再断线就退出
                               #   必须 < 虚线后到直角弯的实线长度（10cm），弯道前恢复正常增益
                               #   又必须 > 虚线周期（25+25=50mm），虚线中间不能退出
PID_DASH_KP_SCALE_T   = 0.45   # 循迹卡虚线模式 Kp 缩放（0.8 -> 0.36）：弯道后带点航向差也拉得回来
PID_DASH_KP_SCALE_4   = 0.125  # 4 光电虚线模式 Kp 缩放（0.8 -> 0.10）：误差是连续的，降得狠一点更稳
PID_DASH_KD_SCALE     = 0.25   # 虚线模式 Kd 缩放（1.6 -> 0.40）
PID_DASH_HK           = 0.8    # 虚线模式航向阻尼（每度航向偏差给多少反向输出）
PID_DASH_H_MAX        = 15.0   # 航向阻尼项限幅（±）：航向估计万一被弯道带偏，也不会猛拽方向
PID_HEAD_MAX          = 1.5    # 航向估计限幅（rad，约 86°）
PID_DASH_HOLD_T       = 5.0    # 虚线模式时间兜底（秒）：编码器不读数时也不会一直低增益
PID_HEAD_ANCHOR_E     = 12.0   # 循迹卡：线在正中（|误差| <= 它）且误差不变才重新对正航向基准
PID_HEAD_ANCHOR_DE    = 0.3    # 循迹卡：误差每拍变化 <= 它 = 车没在横向移动（航向基准可信）
PID_HEAD_ANCHOR_E4    = 25.0   # 4 光电：误差量纲更大（15/毫米），阈值同比例放大
PID_HEAD_ANCHOR_DE4   = 2.5
PID_DASH_D_MAX        = 12.0   # 虚线模式 D 项限幅（±）：线滑出阵列时重心误差会突跳到 ±99，
                               #   不限幅 D 项会瞬间给出几十的输出，把车拽歪
PID_CZ_EDGE_ON  = 0.35   # 4 光电虚线边缘保护：上一拍 P2/P3 归一化都 <= 它 = 线正压在正中
PID_CZ_EDGE_OFF = 0.85   # 这一拍有一路 >= 它 = 那一路整路掉到底色（虚线边界）

# ------- 「转角度」几何参数：车体转角 -> 编码值 -------
#  纯靠编码值算，不需要陀螺仪。原理就一句话：车体转过的角度 = 两轮走过的弧长差 / 轮距。
#      双轮转（绕车身中心）：两轮各走 θ × B/2  -> 编码值 = θ·B·CPR / (360·D)
#      单轮转（绕另一只轮）：驱动轮走 θ × B    -> 编码值 = θ·B·CPR / (180·D)
#  所以同样的角度，单轮转的编码值正好是双轮转的两倍 —— 驱动轮要多走一倍的路。
#
#  ★ 编码值（CPR）有官方文档依据，《电子器件帮助手册》各电机页「编码精度 / 编码值」：
#      BE-3582 大型积木减速电机   200rpm   360/圈   堵转 3.0kgf.cm  ≤2A   -> E005 = 1
#      BE-9523 竞赛版积木减速电机  200rpm  2048/圈   堵转 5.0kgf.cm  ≤5A   -> E005 = 2
#      BE-3579 中型积木减速电机   160rpm   360/圈   堵转 3.5kgf.cm  ≤1.5A -> E005 = 3
#    （另有 BE-3568 高速马达 300rpm 780/圈，E005 里没有这一档，
#      真要用就把本表对应那一格改成 780，否则转角度会少转 2.17 倍）
#
#  ★ 轮径：不在代码里填，改成控制器「数据修改」页的地址，两级：
#      E017  轮径 ×10（0.1cm）—— 最高优先。换非标轮胎 / 轮胎磨薄了，直接填这里，
#            比如实测 Φ62.5mm 就填 63；「初始化」积木会把生效值回写到这里。
#      E004  轮胎类型 —— E017 没填或填了脏数据时才查表：
#              1 = 小轮胎  JMC-JM-0209「6525」  Φ65 × 25mm  ->  6.5 cm
#              2 = 大轮胎  JMC-JM-0242「7020」  Φ70 × 20mm  ->  7.0 cm
#              0 或没填 -> 按小轮胎算（老车不填也能跑）
#    和 E005（电机类型）/ E007（阵列类型）同一套用法，换车只改控制器不改程序。
#    （轮胎压扁、磨薄会让有效直径小一点点，那部分交给 PID_TURN_TRIM 收）
#
#  ★ 轮距（B）是**装配尺寸，官方哪里都没有** —— 它取决于你把电机装在底盘的哪两排孔上。
#    只能自己量：左右两个轮胎触地点中心距。不想量就按 README「转角度」章那个
#    「拿官方 move 库当尺子」的标定法反推（不用卡尺，只用编码值）。
#    填错不会报警，表现只是「转多 / 转少」，用 PID_TURN_TRIM 能整体纠正。
PID_TIRE_ADDR   = 4        # E004：轮胎类型
PID_TIRE_SMALL  = 1        #   1 = 小轮胎「6525」Φ65
PID_TIRE_BIG    = 2        #   2 = 大轮胎「7020」Φ70
PID_WHEEL_D_TAB = [6.5, 7.0]   # 下标 0 = 小 / 1 = 大，单位 cm（只是 E017 没填时的默认表）
PID_WHEEL_D_ADDR = 17      # E017：轮径 ×10（0.1cm）——「初始化」积木写，控制器上也能手改
PID_WHEEL_D_MIN  = 30      #   E017 < 30（3.0cm）当脏数据，退回 E004 查表
PID_WHEEL_D_MAX  = 200     #   E017 > 200（20.0cm）同上
PID_WHEEL_B     = 12.0     # 默认轮距 cm（E008 没填 / 脏数据时兜底）
PID_WHEEL_B_ADDR = 8       # E008：轮距（mm，整数）—— 控制器填一次，转角度/航向/显示角度共用
PID_WHEEL_B_MIN  = 60      #   E008 < 60（6.0cm）当脏数据，回退 PID_WHEEL_B
PID_WHEEL_B_MAX  = 400     #   E008 > 400（40.0cm）同上
PID_ENC_CPR_TAB = [360, 2048, 360]   # 每圈编码值，下标 = E005-1（白红 / 灰红 / 小型）
PID_TURN_SP     = 40       # 转角度转速（速度单位 0~100）
PID_TURN_TRIM   = 1.0      # 转角修正系数：实测转多了填 0.95，转少了填 1.05
PID_TURN_SLOW   = 300      # 目标编码值小于这个数时按目标降速（短转停得更准）

# ------- 「转到线」转正（只对 4 光电生效） -------
#  4 光电只有 4 路、间距大，两段判定（先到 -> 后到）停下来的时候，
#  线只是「刚刚压上后到那一路」，车身还差一点点才正对线。
#  这里再加一段：换慢速继续转，直到「后到那一路离开线」——
#  线落到它外侧、更靠近阵列中心，车身才算真正转正。
#
#    PID_TURN_SETTLE = 0  关闭：两段判定到就停（老行为）
#                    = 1  开启：三段判定（默认，4 光电）
#  循迹卡 7 路分辨率高，两段判定已经够准，这个开关对它无效。
#
#  ★ 如果实测发现「转正段转过头了」（车明显歪向另一边）：
#     先把 PID_TURN_SETTLE 改成 0 退回两段，
#     再把 PID_TURN_SETTLE_SP 调小（比如 12）试试 —— 慢速下「刚压线」判得更准。
PID_TURN_SETTLE     = 1
PID_TURN_SETTLE_SP  = 20    # 转正段转速（比转弯速度 40 慢，避免一下冲过头）
PID_TURN_SETTLE_MAX = 200   # 转正段保险丝（次）：等不到就停在原地，不报警
PID_JUNC_EDGE  = 1       # 路口判定：最外侧连续几路压线才算。改成 2 可减少误判
PID_JUNC_HOLD  = 3       # 路口判定：连续这么多周期都命中才算真路口（防虚线误判）

# ------- 连着两块「巡线遇路口停」选同一种路口 -------
#  问题：第一块停在右路口之后，车还压着横线，第二块一进循环路口判定就成立，
#        攒够 PID_JUNC_HOLD 拍立刻又「停」一次 —— 同一个右路口被消耗两次，车几乎没动。
#        （带「+冲出」的积木没这个问题：它冲过去了，第二块看到的是干净路面。）
#  修法：第二块发现「上一块就停在这个路口上，而且现在还压着」，先巡线开出去，
#        离开路口之后再开始找下一个 —— 和「+冲出」的效果一致。
#  只在前一块「停」在这个路口时才触发；程序刚启动时车摆在哪就停在哪，不受影响。
PID_JUNC_LEAVE      = 1    # 1 = 开（默认）/ 0 = 关，退回「同一路口停两次」的老行为
PID_JUNC_LEAVE_MAX  = 2.0  # 开出去最多花多少秒（保险丝），0 = 不限
PID_JUNC_LEAVE_HOLD = 3    # 连续这么多拍确认「已经离开路口」才算真离开（去抖）

# ------- 大偏差自动降速（直角弯 / 急弯用） -------
#  为什么需要它：差速被 PID_MAX_OUT 封顶后，速度 50 时饱和输出是
#     左轮 = 50+60 -> 夹到 100，右轮 = 50-60 = -10，
#     平均还在以 45 的速度往前冲，转弯半径约 60mm —— 车是「带着速度画大圈」。
#  直角弯要求车心到弯角附近原地拐 90 度，兜大圈就会冲过弯角 / 扫到旁边的线。
#  这里按误差大小把基础速度降下来：误差越大车越慢，圈越小，直角才拐得过去。
#  直线和缓弯完全不受影响（|误差| <= PID_SLOW_ERR 时系数是 1.0，速度原样）。
#  量纲：循迹卡和「示教过的 4 光电」都是 ±100。填 PID_SLOW_ERR = 0 可整个关闭。
PID_SLOW_ERR = 60        # 误差超过这个值开始降速（0 = 关闭）
PID_SLOW_MIN = 0.4       # 误差到满量程时基础速度保留的比例（0.4 = 降到四成）
PID_SLOW_FLOOR = 15      # 降速后的最低基础速度（0 = 不设下限）
                        #   防止「本来速度就低 + 降速」后低于电机死区，车直接停住

# ------- 弯道前馈：用「误差变化率」提前降速（方案 4） -------
#  上面那套 slow_speed 只看「当前误差有多大」，属于事后补救：
#  直角弯要等误差已经涨到 60 才开始减速，那会儿车已经带着速度冲进弯里了。
#
#  这里加一层前馈：误差还在**变大**（err 与 derr 同号）时，
#  用「预测的下一拍误差」代替当前误差去判降速 —— 弯道入口提前减速；
#  误差已经稳定或在收敛时不放大，出弯提前恢复速度。
#
#      等效误差 = |err| + |derr| × PID_SLOW_LEAD     （上限 100）
#
#    PID_SLOW_LEAD = 0    关闭前馈（退回只看当前误差的老行为）
#                  = 1.0  推荐：误差 40 且每拍涨 20 -> 等效 60，刚好开始降速
#                  = 2.0  更激进，弯道入口减速更早，但直道偶发噪声也会触发
PID_SLOW_LEAD = 1.0

# 「走距离 / 巡线」的停滞保护：编码值连续这么久没有增长，就认为车已经走不动了
#   单位是秒。填 0 表示关闭这个保护（回到原来「一直等下去」的行为）。
#   注意它看的是「有没有进展」，不是「总共花了多久」——
#   同样的编码值，速度调慢时耗时会成倍变长，按总时间卡死会把正常的长距离截断在半路。
PID_GO_TIMEOUT = 3.0

# ------- 匀加速 / 匀减速（官方 G58 / G56 的同款实现）-------
#  原来起步就是全速、停车直接断油：起步瞬间打滑丢线，高速停车靠溜、停点随速度漂。
#  现在所有「走距离类」动作都过 ramp()：从 0 逐步加到目标速度，
#  到点前按官方线性律减速，减到 PID_STOP_V 再停。
#
#  官方 go_bmp.c / turn_angle.c / line_bmp.c 三个动作函数用的是同一条线性减速律：
#     进入条件： remain <= 10 * v_now - G56     （remain / v_now 都是编码值单位，v_now 是实测速度）
#     目标速度： v = remain / 10 + G56 / 10     （到点时正好减到蠕行速度 G56/10，几乎不过冲）
#  性质：每周期按当前速度的 1/10 线性衰减，速度越高减得越狠、低速时很柔，
#  停点精度只取决于编码值读数，和速度、电池电压都没关系。
#  「10」是无量纲的周期数，不随循环快慢变化，所以这条律可以原样搬过来。
#
#  唯一要标定的是「速度 1 相当于每周期多少编码值」：
#     官方由 G52 决定且循环固定 15ms；Python 循环周期随程序而变，
#     所以改成运行时实测（go_straight / xunxian_distance 巡航时自动标定，见 rate_learn）。
PID_ACC      = 1.5      # 加速度：每个周期速度加多少（速度单位）
PID_DEC      = 10.0     # 减速度上限：每周期速度最多减这么多（速度单位）
                        #   正常减速由线性律自己算，这里只防编码值跳变把速度砍得太猛
PID_STOP_V   = 4        # 到点蠕行速度（相当于官方 G56/10）
PID_ENC_RATE = 2.0      # 标定：速度 1 时每周期编码值增量（偏大=提前减速=停点准但略慢）
PID_ENC_AUTO = 1        # 1 = 巡航时自动标定 PID_ENC_RATE（推荐）；0 = 只用手动填的值

# ------- 编码值标定尺：按电机给初始值 -------
#  PID_ENC_RATE 正比于「转速 × 每圈编码数」，三种电机差得很远：
#      白红 BE-3582 ：200rpm × 360 编码/圈   -> 2.0
#      灰红 BE-9523 ：200rpm × 2048 编码/圈  -> 11.4（编码密 5.7 倍）
#      小型 BE-3579 ：160rpm × 360 编码/圈   -> 1.6
#
#  ★ 灰红电机为什么必须单独给：它每圈 2048 个编码值，是白红的 5.7 倍。
#    如果沿用 2.0，减速律会把「还差多少编码值」算错 5.7 倍 ——
#    现象就是第一次「走距离」减速开始得太晚，直接冲过停点很多。
#    自动标定（PID_ENC_AUTO）要跑过一段匀速巡航才学得会，第一次来不及。
#
#  ★ 装载规则：每种电机只在「第一次用到」时装一次初始值，之后不再覆盖，
#    自动标定学到的值能一直保留。换电机（换 E005）会重新装那一组。
#    PID_ENC_TAB_ON = 0 可整个关掉，退回「全部用上面那个 2.0」的老行为。
PID_ENC_RATE_TAB = [2.0, 11.4, 1.6]   # 下标同 motor_idx()：白红 / 灰红 / 小型
PID_ENC_TAB_ON   = 1
_enc_inited = [0, 0, 0]               # 每种电机的初始值是否已经装过

# ------- 停车方式 -------
PID_STOP_SETTLE = 0.002  # 溜停系数（秒/速度单位）：停车后等 速度×此值 秒让车停稳
                         #   速度 50 时 = 0.1s（和旧版一致），速度 80 时 = 0.16s
PID_BRAKE       = 0      # 反相制动开关（官方 E065 同款）：1 = 停车前先 speed_control(-20,-20) 点一下刹

# ------- 路口提示音 -------
#  比赛里最想知道的是「程序到底认没认出这个路口」。
#  原来蜂鸣器是在「停稳之后」才响：带 +冲出 的时候，等听见声音车已经冲过路口了，
#  根本来不及判断。这里改成「确认路口的那一刻立刻响」。
#
#    PID_JUNC_BEEP = 1  确认路口 -> 立即短鸣一声（默认）
#                  = 0  关闭提前响，退回老行为（停稳时响 速度×PID_STOP_SETTLE 秒）
#
#  响的位置就是「发现路口」的那一拍，不带 +冲出 时 = 停车位置；
#  带 +冲出 时 = 冲出起点之前，所以听到声音就知道「已经认到路口，接下来要冲了」。
PID_JUNC_BEEP   = 1
PID_JUNC_BEEP_T = 0.06   # 短鸣时长（秒）。嫌声音短就加到 0.1，嫌吵就减到 0.04

# ------- 电池电压补偿（官方 gongli）-------
#  电池从满电 8.4V 掉到 7.0V，同样功率下速度明显变慢：走距离、转角度、
#  巡线速度全部漂移，上午调好的参数下午电池旧一点就不对。
#  官方底层每个动作都乘「基准电压/实测电压」，这里照做。
#  标定方法：换新电池、车放赛道上，读一次 rcu.GetInVotage() 填到 PID_VOLT_REF。
#  单位注意：官方 C 代码里 80.0/volt 对应 8.0V，即返回值是 0.1V；
#            如果你的控制器返回 760 这类（0.01V），把基准改成 800。
PID_VOLT_REF = 80.0
PID_VOLT_K   = 1.0

# ------- 脱线饱和兜底（官方 tuoxianjiance 同款）-------
#  官方判据：某一路模拟值贴到量程两端（<2 或 >254）就算这路「没看到线」，
#  两路都这样 = 脱线。好处是不用示教，开机就能用。
#  量程注意：这条判据只给 4 光电用（循迹卡另有 PID_MIN_SUM 黑度总和判据）。
#            4 光电是 12 位 ADC（0~4095），所以阈值取 4 / 4090。
#            如果你的 4 光电是 8 位固件（读数不超过 255），改成 2 / 250。
#            ★ 之前这里错填成 1020（按 10 位算），白底读数一旦超过 1020
#              就会被当成「贴量程」误判脱线，车会原地打转，已修正。
PID_CZ_ADC_MAX = 4095    # 4 光电量程上限（12 位 ADC）
PID_CZ_SAT_LO = 4
PID_CZ_SAT_HI = 4090

# ------- 增益速度自适应（官方 goline 的 turn 随速度放大）-------
#  官方：turn = (P·cha + I·inter + D·微分) × (速度 + 100 + 4×转向速度) × G10/17000
#  速度越高，同样的偏差需要更大的修正量（车跑偏得更快），否则高速时明显跟不上。
#  这里简化成线性放大：turn × 速度 / 基准速度。基准速度时系数正好是 1，手感不变。
#  填 0 = 关闭（默认）；填 50 = 「速度 50 系数 1、速度 100 系数 2、速度 25 系数 0.5」。
PID_GAIN_SP = 0

# ------- 路口缓冲期 -------
#  刚压过横线的那几拍，误差会被横线瞬间拉到 0 或直接翻转，
#  积分会乱攒、D 项会猛拽一下，车容易在路口后面画个 S。
#  这里让过路口后的前 N 个巡线周期「不累积分、不算 D」，等车重新咬住主线再恢复。
#  填 0 = 关闭（默认）；一般填 3~8。
PID_JUNC_QUIET = 0

# ------- 对齐 / 扫线找线（官方 alighfun / shao 的简化版）-------
PID_ALIGN_SP   = 25      # 「对齐」默认转速（原地慢转，太快容易转过头）
PID_ALIGN_MAX  = 1200    # 「对齐」最大转角（编码值），转满还没对上就放弃并双短声
PID_ALIGN_FLIP = 0       # 「两侧对齐」转向方向：0 = 标准（左压线就左转）
                         #   万一实测发现越对越偏，改成 1 整体反向（传感器装反时用）
PID_FIND_SP    = 30      # 「扫线找线」默认转速
PID_FIND_MAX   = 2500    # 「扫线找线」最大转角（编码值）
PID_SHOOT_FIND = 600     # 「巡线前冲」中途脱线时，允许原地扫线找回的最大转角

def motor_idx():
    # E005：1 白红 -> 0 ；2 灰红 -> 1 ；3 红色小型 -> 2
    #   其它值（0 / 未接 / 老固件读不到）一律按白红处理，和以前完全一样，
    #   所以老车不会因为这次改动有任何行为变化。
    v = rcu.GetData(PID_MOTOR_ADDR)
    if v == PID_MOTOR_GR:
        return 1
    if v == PID_MOTOR_SM:
        return 2
    return 0

_mode_cached = -1        # 缓存的阵列类型（0 = 4 光电 / 1 = 循迹卡）；-1 = 本周期还没读

def mode_refresh():
    # 作废阵列类型缓存，让下一次 mode_idx() 重新读 E007
    #   每个动作开头 / 每个巡线周期开头各调一次，所以「中途换阵列」照样立刻生效
    global _mode_cached
    _mode_cached = -1

def mode_idx():
    # E007：7 = 循迹卡 -> 1 ；4（或其它）= 4 光电 -> 0
    #   ★ 带缓存：use_trace() 在一个巡线周期里会被调十几次
    #     （read_black 7 次、line_on 若干次、junction_detect 1 次…），
    #     每次都去读一遍 E007 完全是浪费。缓存由 mode_refresh() 作废，
    #     apply_param() / volt_update() 每周期刷新一次，行为不变。
    global _mode_cached
    if _mode_cached < 0:
        m = PID_FORCE_MODE
        if m == 0:
            m = rcu.GetData(PID_MODE_ADDR)
        _mode_cached = 1 if m == PID_MODE_TRACE else 0
    return _mode_cached

def param_idx():
    # 六组参数的下标 = 电机序号 * 2 + 阵列序号
    #   0 白红+4光电  1 白红+循迹卡
    #   2 灰红+4光电  3 灰红+循迹卡
    #   4 小型+4光电  5 小型+循迹卡
    # 注：4 光电的误差统一是 ±100 量纲（归一化或二值兜底），
    #     所以 4 光电实际用的是「同电机 + 循迹卡」那一组，
    #     这里必须和 apply_param() 保持一致，否则查询积木会显示错组号。
    i = motor_idx() * 2 + mode_idx()
    if i % 2 == 0:
        i = i + 1
    return i

def apply_param():
    # 按 E005 + E007 把对应那一组装载到「当前生效值」上
    # 每个巡线周期调用一次，所以中途换电机 / 换阵列也能立刻生效
    # 如果积木「设置PID Kp Ki Kd」用过（PID_SET_CFG[0] = 1），就直接用积木里填的值
    # 4 光电示教过（cz_normed_ready()）时误差已归一化到 ±100，
    # 增益自动换用同一电机的循迹卡那一组，见参数表上方的说明
    global PID_KP, PID_KI, PID_KD
    mode_refresh()           # 本周期重新读一次 E007，之后 use_trace() 全部走缓存
    mi = motor_idx()
    enc_rate_init(mi)        # 编码值标定尺（幂等；volt_update 里也会调一次）
    if PID_SET_CFG[0] == 1:
        PID_KP = PID_SET_CFG[1]
        PID_KI = PID_SET_CFG[2]
        PID_KD = PID_SET_CFG[3]
    else:
        i = mi * 2 + mode_idx()      # 复用刚读到的 mi，省一次 E005 读取
        if i % 2 == 0:
            # 4 光电的误差现在统一是 ±100 量纲：
            #   示教数据可用 -> 归一化；不可用 -> 二值差 ×100（见 cz_error）。
            # 所以一律用「同电机 + 循迹卡」那一组增益。
            # 以前没示教时用的是 0.015 那组配原始差值（几百~几千），
            # 换成二值后量纲变了，必须跟着换参数，否则修正量只有 1.5，车根本不动。
            i = i + 1
        PID_KP = PID_KP_TAB[i]
        PID_KI = PID_KI_TAB[i]
        PID_KD = PID_KD_TAB[i]
    # 虚线模式（检测到缺口后自动进入）：增益按缩放系数降低，离开虚线自动恢复
    #   距离 / 时间任一超限就退出：编码器没读数时 wheel_dist() 不增长，靠时间兜底
    if _dash_until_d[0] > 0.0:
        if wheel_dist() > _dash_until_d[0] or time.time() > _dash_until_t[0]:
            _dash_until_d[0] = 0.0
            _dash_until_t[0] = 0.0
        else:
            if use_trace():
                PID_KP = PID_KP * PID_DASH_KP_SCALE_T
            else:
                PID_KP = PID_KP * PID_DASH_KP_SCALE_4
            PID_KD = PID_KD * PID_DASH_KD_SCALE

# ---------------- 巡线颜色：0 = 白线，1 = 黑线 ----------------
#  ★ 用 list 存，不用普通变量，原因和上面的 PID_SET_CFG 一样：
#    积木生成的 var_xun_xian_yan_se = 0 如果落在函数体内，就只是局部变量，
#    底层所有函数读到的仍然是全局的 1 —— 于是「积木选了白线，车却按黑线跑」。
#    这就是四光电和循迹卡都巡不了白线的直接原因。
#    现在积木改成调用 set_line_color(0/1)，由它去改 list 元素，
#    不管生成在模块级还是函数内，都一定写到同一份数据上。
#  ★ 注意：底层不再有 var_xun_xian_yan_se 这个变量，改它不会有任何效果。
PID_CFG = [1]            # [0] = 巡线颜色

def line_color():
    # 0 = 白线，1 = 黑线
    return PID_CFG[0]

def set_line_color(v):
    # 「初始化 巡线颜色」积木调用这个函数
    # 同时接受 0/1 和 "0"/"1"，防止生成器把下拉值当字符串传进来
    if v == 0 or v == "0":
        PID_CFG[0] = 0
    else:
        PID_CFG[0] = 1

var_zhuan_wan_su_du = 40 # 「转到线」的转弯速度（固定 40）

# 「转到线」的两段判定通道： [左转先到, 左转后到, 右转先到, 右转后到]
#   4 光电 ： 左转 P1 -> P2      右转 P4 -> P3
#   循迹卡 ： 左转 ch1 -> ch4    右转 ch7 -> ch4
#
#  ★ 4 光电为什么只扫到相邻那一路（P2 / P3），不像循迹卡那样扫到 ch4：
#    4 光电只有 4 路、间距大。如果全速扫到 P3 才停，线已经在 P3 上
#    （中心偏右），再想「转正」只能往右多转，越转越偏。
#    改成扫到 P2 就停（此时线在中心偏左），再交给 turn_settle() 慢速转，
#    线正好落到 P2/P3 边界 = 阵列正中。右转对称（扫到 P3，转正段把线推到 P2/P3 边界）。
#    循迹卡 7 路间距小，两段判定本身已经落在中心附近，所以扫到 ch4 就停，不做转正段。
PID_TURN_4 = [1, 2, 4, 3]
PID_TURN_7 = [1, 4, 7, 4]

# 循迹卡重心法的位置权重：通道 1~7 对应 -3 ~ +3
PID_W7 = [-3, -2, -1, 0, 1, 2, 3]

# ---------------- 传感器读取 ----------------
#  4 光电 ： 巡线用模拟量 sensor.GetLightSensor(i)；压线判断用数字量 GetLightSensorData(i)
#  循迹卡 ： trace.GetTraceV2I2CState(P1端口, i)
#  巡线颜色 ： line_color() -> 黑线 = 1，白线 = 0
def use_trace():
    # 当前是否用循迹卡（7 光电）：E007 == 7
    return mode_idx() == 1

# ------- 循迹卡「压线电平」：通道读到几才算压线 -------
#  循迹卡的数字量有三种约定，不同批次/固件不一样：
#      A. 1 = 检测到线（卡自己带阈值，不分黑白）
#      B. 1 = 看到亮/白（跟模拟光值同向）
#      C. 1 = 看到黑（少数老固件）
#  写死任何一个值，总有一种「线 + 卡」的组合会判反 —— 车直接往线外跑。
#
#  通用判据：线永远是窄的，压线的通道一定是少数派。
#      数一遍 7 路里读到 1 的个数 cnt：
#          cnt 1~3  -> 少数派是 1 -> 压线电平 = 1（约定 A / B 的黑线）
#          cnt 5~6  -> 少数派是 0 -> 压线电平 = 0（约定 C，或约定 B 的白线）
#          cnt 4    -> 4:3 平局，判不出，返回 -1
#          cnt 7    -> 全 1，可能是路口，也可能是脱线，返回 -1
#          cnt 0    -> 全 0，整排都没读到 1，返回 -2
#
#  ★ cnt = 7 必须排除，不能当成「多数派是 1」！
#    7 路全读到 1 有两种情况：车压在十字/T 路口上，或者传感器脱线。
#    如果这时把电平缓存成 0，车开过路口后整片判断就反了 ——
#    现象是「前面巡得好好的，过了一个路口就开始往线外跑」。
#
#  ★ cnt = 0 要和「路口」分开处理，返回值不同（-2）。
#    全 0 意味着这一排没有任何一路读到 1。绝大多数约定下这就等于「车不在线上」，
#    必须让 on_line() 全部返回 False，才会走脱线找线。
#    如果按 line_color() 兜底：白线(0) + 约定A 时 on_line 会把 7 路全判成压线，
#    sum_v = 700 -> 误认为整排压线 -> 车直着冲出去，永远不找线。
#
#  ★ 白线千万不能直接写死 1。
#    白线 + 约定 A/B -> 压线是 1；
#    白线 + 约定 C（1=看到黑，黑底白线）-> 压线是 0，背景才是 1。
#    之前那版给白线特判 1，遇到约定 C 的卡就整片判反 —— 这是白线巡不了的第二个原因。
#    现在黑白线走同一套少数派判定，不再特判。
#  PID_TRACE_LEVEL：-1 = 自动判定（推荐）；0 / 1 = 手动强制
PID_TRACE_LEVEL = -1
_level_cache = -1        # 已判定出来的压线电平（0/1）；-1 = 还没判出来
_level_var   = -1        # 判定时的巡线颜色，颜色变了要重判
_level_now   = -1        # 本周期实际使用的电平；-1 = 本周期还没判

# ------- 循迹卡：模拟值重心法（精度优化） -------
#  原来 read_black() 只有 0 / 100 两档，重心法实际是「在压线的那几路里取平均」，
#  误差只有 7 个离散值（-99 -66 -33 0 +33 +66 +99），过弯是一跳一跳纠正的。
#  循迹卡本来就能读每路的模拟值（trace.GetTraceV2I2C，0~4095，官方文档确认），
#  用它做加权，误差变成连续值，过弯平滑得多。
#  ★ 读的时候 mode 必须写 20 + 通道号（官方块就是这么生成的），
#    传 1~7 读回来全是 0，会静默退回二值，看起来「没生效」。
#
#    PID_TRACE_ANALOG = 1  用模拟值（默认）：直道自动退回二值、弯道用连续值
#                     = 0  只用二值（老行为）
#
#  自适应归一化，不需要标定：
#    每周期取 7 路模拟值的最大/最小当「底色 / 压线」，
#    极差小于 PID_TRACE_CONTRAST 时认为没有对比度（直道 / 全白 / 传感器没读上），
#    自动退回二值判定 —— 所以这个功能坏不了事，最差就是回到老行为。
PID_TRACE_ANALOG    = 1
PID_TRACE_CONTRAST  = 300    # 7 路模拟值极差小于此值 -> 退回二值（0~4095 量程）
PID_TRACE_ON        = 50     # 模拟值判压线的门槛：黑度 ≥ 这个值才算「压上了」
_trace_raw = [0, 0, 0, 0, 0, 0, 0, 0]   # 本周期 7 路模拟值，下标 1~7
_trace_lo  = 0                          # 本周期 7 路最小值
_trace_hi  = 0                          # 本周期 7 路最大值
_trace_ok  = False                      # 本周期极差够不够大（够大才用模拟值）

def trace_refresh():
    # 一次读 7 路模拟值，算极差，判断这一周期能不能用模拟值
    global _trace_lo, _trace_hi, _trace_ok
    lo = 4095
    hi = 0
    for i in range(1, 8):
        # ★ 模拟值寄存器 = 20 + 通道号。
        #   官方块 GetTraceV2I2C 就是按 mode = 20 + 通道 生成的；
        #   直接传 1~7 是无效寄存器，读回来全是 0 ——
        #   极差恒为 0，_trace_ok 永远是 False，等于模拟值一直没生效、
        #   全程跑在数字量兜底上（精度白瞎了）。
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
    _trace_ok = (hi - lo) >= PID_TRACE_CONTRAST

def trace_black(i):
    # 第 i 路的「黑度」1~100：压得越深越接近 100
    #   调用前必须已经确认这一路压线（read_black 负责门控）
    #   黑线：读数小 -> 越靠近最小值黑度越大
    #   白线：读数大 -> 越靠近最大值黑度越大
    #   极差不够（直道 / 全白 / 传感器没读上）-> 一律按 100 处理，等于退回二值
    if not _trace_ok:
        return 100.0
    span = _trace_hi - _trace_lo
    if line_color() == 1:
        n = (_trace_hi - _trace_raw[i]) * 100.0 / span
    else:
        n = (_trace_raw[i] - _trace_lo) * 100.0 / span
    if n < 1.0:
        return 1.0
    if n > 100.0:
        return 100.0
    return n

def count_one(n):
    # 数一遍阵列里读到 1 的路数
    cnt = 0
    for i in range(n):
        if trace.GetTraceV2I2CState(PID_TRACE_PORT, i + 1) == 1:
            cnt = cnt + 1
    return cnt

def trace_level():
    # 返回「压线时通道读到几」：
    #   0 / 1 = 判定成功
    #   -1    = 判不出（4:3 平局，或全 1 的路口）
    #   -2    = 整排全 0（车不在线上，或「1=看到黑」的卡压在白线路口上）
    global _level_cache, _level_var
    if _level_var != line_color():
        # 巡线颜色被改了（黑线地图 <-> 白线地图切换），电平要重新判定
        _level_cache = -1
        _level_var   = line_color()
    if _level_cache >= 0:
        return _level_cache
    if PID_TRACE_LEVEL >= 0:
        _level_cache = PID_TRACE_LEVEL
        return _level_cache
    cnt = count_one(7)
    if 1 <= cnt <= 3:
        _level_cache = 1            # 少数通道读到 1 -> 1 就是压线
    elif cnt == 5 or cnt == 6:
        _level_cache = 0            # 多数通道读到 1 -> 0 才是压线
    elif cnt == 0:
        return -2                   # 整排全 0：不能缓存（含义见 refresh_level）
    else:
        return -1                   # 4 平局 / 7 全 1（路口），下个周期再判
    return _level_cache

def refresh_level():
    # 每个巡线周期开头调用一次，把本周期要用的电平算出来。
    # 这样 on_line() 在紧循环里（比如「转到线」等线）不会每次都重读 7 路 I2C，
    # 否则光读传感器就能把巡线周期拖到几十毫秒，PID 直接失控。
    global _level_now
    lv = trace_level()
    if lv == -2:
        # 整排全 0，两种可能：
        #   a) 车真的不在线上（脱线 / 开机就在赛道外）
        #   b) 「1=看到黑」型循迹卡 + 白线：整排压着黑色横线路口
        # 保持上一周期的电平即可区分两者：
        #   a) 上一周期判的是 1，全 0 一个都对不上 -> on_line() 全部 False
        #      -> 正常触发脱线找线；
        #   b) 上一周期判的是 0，全 0 全部命中 -> 路口能被识别出来。
        # 首次调用时 _level_now 还是 -1，同样全部对不上，行为一致。
        pass
    elif lv < 0:
        _level_now = line_color()   # 路口等判不出的情况：按颜色约定兜底
    else:
        _level_now = lv

# ---------------- 4 光电视教（官方「场地学习」的轻量版） ----------------
#  4 光电的模拟光值没有绝对意义：不同批次、环境光、线色下「多少算压线」都不一样。
#  官方靠跑一遍设置.bin 把学习值写进 E025-E063；这里用积木达到同样效果，两步：
#      1) 把车放到底色上（不在线上）  -> 「示教 4光电 [底色光值]」
#      2) 把 2、3 路探头压在轨迹线上  -> 「示教 4光电 [压线光值]」
#  两步都做过之后（cz_normed_ready() 为真），一次解决三件事：
#      - on_line()   按光值判，不再依赖数字量极性（换批次/换固件都不怕）
#      - 巡线误差归一化到 ±100，和循迹卡同量纲，增益自动换用循迹卡那组
#      - 脱线判据生效：4 光电原来根本没有脱线检测，脱线后会直着跑出去
#
#  ★ 和「数据测试」扩展的场地学习是同一件事，二选一：
#      场地学习 = 扫一段时间取最大/最小值，写进控制器，断电不丢（推荐，更准）
#      示教积木 = 两次静态快照，只存在变量里，重跑就没（适合临时改参数）
#    用场地学习之后，程序里就不用再拖这两块示教积木了；
#    即使留着，示教时黑白差太小会自动作废（见 PID_CZ_LEARN_MIN），不会毁掉记住的数据。
PID_CZ_LINE = [-1.0, -1.0, -1.0, -1.0]   # 压线光值（示教）；-1 = 没学过
PID_CZ_BG   = [-1.0, -1.0, -1.0, -1.0]   # 底色光值（示教）；-1 = 没学过
PID_CZ_TOL  = 200                       # 只学了压线时的压线容差（光值单位）
PID_CZ_LOST = 0.6                       # 归一化脱线阈值：P2/P3 两路都超过它判脱线
PID_CZ_LOST_N = 3                       # 连续这么多拍才算真脱线（单拍光值抖动不算）
PID_CZ_BG_TOL = 0.15                    # 判脱线时，实际光值必须离底色不到黑白差的 15%
PID_CZ_SPAN_REL = 45                    # 某路黑白差不到 4 路中位数的 45% -> 不认这一路
                                        #   （混用不同款光电 / 安装高度差太多时会这样）
PID_CZ_MODE = [0]                       # 0 = 归一化连续误差；1 = 二值兜底
                                        #   （二值时误差只有 -100/0/+100，不能拿去算降速）
_cz_lost_n = [0]                        # 连续判到脱线的拍数（单拍抖动不算）
_cz_both = [0]                          # 4 光电：上一拍 P2/P3 是否都压在线上（线在正中）
_cz_soft_prev = [0]                     # 4 光电：上一拍是否在软修正/缺口里（出窗口第一拍跳过 D）

# ---- 「让车记住」：从控制器读回「数据测试」扩展场地学习存下的示教值 ----
#   场地学习学完会写两个东西（断电不丢）：
#       中点   = sensor.SetLightSensorThreshold(p, (压线 + 底色) / 2)
#       黑白差 = rcu.SetData(E011 + p - 1, |底色 - 压线|)
#   这里把两者合起来还原示教值，重跑程序不用再教一遍。
#   只读 E011~E014（官方「用户自由存放数据区」，明文）；
#   E025 之后是加密的学习值，读了也是密文，别碰。
#   ★ 为什么从 E001~E004 搬到 E011~E014：E004 让给「轮胎类型」了
#     （E004 = 1 小轮胎 / 2 大轮胎，和 E005 电机类型、E007 阵列类型同一套用法）。
#     搬家的代价：升级后要重扫一次场地学习，否则读不到旧数据会退回二值兜底。
PID_CZ_SAVED     = 1        # 1 = 开机自动读回；0 = 只认程序里的「示教 4光电」
PID_CZ_SAVE_BASE = 11       # 黑白差起始地址：P1~P4 -> E011~E014
PID_CZ_SAVE_MIN  = 50       # 黑白差小于这个值视为无效（没学过 / 学废了）
PID_CZ_LEARN_MIN = 100      # 示教时的最低黑白差：低于它说明车没摆正 / 探头没读到
                            # 填 0 = 关掉这项检查（老行为：示教什么就写什么）

def learn_cz(what):
    # 「示教 4光电」积木：what = 1 记录压线光值；what = 0 记录底色光值
    # 白线地图就压白线、放黑底；黑线地图就压黑线、放白底，和「初始化 巡线颜色」一致
    #
    # ★ 带保护：两步都有数据之后会校验黑白差。太小（车没摆正、探头悬空、线没盖住）
    #   就把这一次示教整个作废并双短声，不会把「场地学习」记住的好数据覆盖成垃圾。
    #   返回 True = 记下了 / 还差一步；False = 数据不可信，已回滚
    old = list(PID_CZ_LINE) if what == 1 else list(PID_CZ_BG)
    for i in range(1, 5):
        v = sensor.GetLightSensor(i)
        if what == 1:
            PID_CZ_LINE[i - 1] = v
        else:
            PID_CZ_BG[i - 1] = v
    if PID_CZ_LEARN_MIN <= 0 or not cz_normed_ready():
        return True                  # 没开检查 / 还差一步，等另一步示教完再校验
    bad = 0
    for i in (1, 2):
        span = PID_CZ_BG[i] - PID_CZ_LINE[i]
        if span < 0:
            span = -span
        if span < PID_CZ_LEARN_MIN:
            bad = bad + 1
    if bad > 0:
        # 只回滚这一次示教的那一组，另一组保持原样
        if what == 1:
            PID_CZ_LINE[:] = old
        else:
            PID_CZ_BG[:] = old
        _stall_beep()
        return False
    return True

def cz_ready():
    # 压线光值是否已示教（脱线判据和 on_line 按光值判的前提）
    for i in range(4):
        if PID_CZ_LINE[i] < 0:
            return False
    return True

def cz_load():
    # 从控制器读回「数据测试」扩展场地学习存下的示教值，填进 PID_CZ_LINE / PID_CZ_BG
    #   「初始化」积木会自动调用，所以学过一次之后重跑程序不用再示教。
    #     中点 mid   = sensor.GetLightSensorThreshold(i)
    #     黑白差 span = rcu.GetData(E011 + i - 1)
    #     黑线：压线是低值 -> 压线 = mid - span/2，底色 = mid + span/2
    #     白线：压线是高值 -> 压线 = mid + span/2，底色 = mid - span/2
    #   返回 True = 至少读回一路（巡线会走归一化 + 脱线检测）；False = 控制器里没数据
    if PID_CZ_SAVED != 1:
        return False
    # ---- 先把 4 路的黑白差都读出来，算一个中位数 ----
    #   混用不同款光电（BE-1146 老款灵敏度低、BE-1158 改进版灵敏度高）时，
    #   各路的黑白差能差好几倍。场地学习是按「绝对黑白差」评分的，
    #   弱的那一路要么被整体判成不合格（旧数据留着不换），
    #   要么勉强过线、但归一化后动态范围被压得很窄 —— 两种情况都会让
    #   误差恒定偏一边，车就一直朝一个方向转圈。
    #   这里用「相对中位数」再筛一遍：明显偏离的那一路直接不认，
    #   让巡线退回二值（每路用自己控制器里的阈值，混用也不受影响）。
    spans = [0, 0, 0, 0]
    valid = []
    for i in range(1, 5):
        s = rcu.GetData(PID_CZ_SAVE_BASE + i - 1)
        if s < PID_CZ_SAVE_MIN or s > PID_CZ_ADC_MAX:
            continue
        spans[i - 1] = s
        valid.append(s)
    med = 0
    if len(valid) > 0:
        valid.sort()
        med = valid[len(valid) // 2]

    got = 0
    for i in range(1, 5):
        span = spans[i - 1]
        if span <= 0:
            continue                     # 没学过 / 学废了：这一路不认
        if med > 0 and (span * 100 < med * PID_CZ_SPAN_REL or span > med * 220):
            continue                     # 跟其他路差太多：传感器不是同一款，不认
        mid = sensor.GetLightSensorThreshold(i)
        if mid <= 0 or mid > PID_CZ_ADC_MAX:
            continue                     # 阈值没写过，不可信
        half = span // 2
        if line_color() == 1:
            line_v = mid - half
            bg_v = mid + half
        else:
            line_v = mid + half
            bg_v = mid - half
        if line_v < 0 or bg_v < 0 or bg_v > PID_CZ_ADC_MAX:
            # 数据不自洽（地址被别的程序占过 / 只学了半套）-> 这一路不认
            continue
        PID_CZ_LINE[i - 1] = line_v
        PID_CZ_BG[i - 1] = bg_v
        got = got + 1
    return got > 0

def cz_normed_ready():
    # 巡线误差是否已归一化：P2/P3 两路的「压线 + 底色」示教都做过
    # 只查示教记录、不读传感器，供 apply_param() 每周期调用
    for i in (1, 2):        # 下标 1 = P2，2 = P3
        if PID_CZ_LINE[i] < 0 or PID_CZ_BG[i] < 0:
            return False
    return True

def cz_norm(i):
    # 第 i 路归一化值：压线 ≈ 0，底色 ≈ 1；缺示教数据返回 None
    # 黑白线通用：归一化量的是「离线上光值有多远、朝向底色」，与颜色无关，
    # 所以示教之后误差不再需要按颜色对调左右轮
    if PID_CZ_LINE[i - 1] < 0 or PID_CZ_BG[i - 1] < 0:
        return None
    span = PID_CZ_BG[i - 1] - PID_CZ_LINE[i - 1]
    if -50 < span < 50:          # 线上线下没差别，示教数据不可信
        return None
    n = (sensor.GetLightSensor(i) - PID_CZ_LINE[i - 1]) / span
    # ★ 限幅：混用不同款光电、换了安装高度、或者示教值放久了，
    #   真实黑白差可能远大于示教值，归一化值会冲到 10 以上。
    #   那样误差恒定巨大 -> 输出饱和 -> 车一直朝一边转。
    #   夹在 [-0.5, 2.0]：压线侧允许一点负值（探头略微过冲），
    #   底色侧最多到 2 倍，最坏也只是「偏得厉害」，不会失控。
    if n < -0.5:
        return -0.5
    if n > 2.0:
        return 2.0
    return n

def on_line(i):
    # 第 i 路是否压线
    global _level_now
    if use_trace():
        if _level_now < 0:
            refresh_level()         # 还没算过：补算一次（判不出时会兜底成 0/1）
        return trace.GetTraceV2I2CState(PID_TRACE_PORT, i) == _level_now
    # 4 光电：示教过就按光值判（免疫数字量极性差异），没示教退回数字量比色
    if cz_ready():
        n = cz_norm(i)
        if n is not None:
            return n < 0.5                       # 离线上光值不到半程 = 压线
        if line_color() == 1:
            return sensor.GetLightSensor(i) < PID_CZ_LINE[i - 1] + PID_CZ_TOL
        return sensor.GetLightSensor(i) > PID_CZ_LINE[i - 1] - PID_CZ_TOL
    # 退回官方数字量：GetLightSensorData 返回「光值是否高于阈值」
    #   ★ 这里以前写的是 == line_color()，极性是反的：
    #     黑线（line_color=1）压线时读数是低值 -> GetLightSensorData = 0，
    #     0 == 1 为假 -> 永远判「没压线」。以前没人发现是因为大家都做过场地学习，
    #     走的是上面 cz_ready() 那一支；现在混用不同款光电时某一路会被剔除，
    #     这条路就成了主路径，必须改对。
    return sensor.GetLightSensorData(i) != line_color()

def read_black(i):
    # 第 i 路的黑度：100 = 压得最深，0 = 没压线（只给循迹卡的重心法用）
    #   PID_TRACE_ANALOG = 1 且本周期极差够大 -> 用模拟值给出 1~100 的连续黑度
    #   否则退回二值 0 / 100（老行为）
    #   use_trace() 先挡一道：4 光电走的是差值法，不该进模拟值分支。
    #
    #  ★ 模拟值有效时不再调 on_line()。
    #    黑度本身就是「这一路压得有多深」，拿同一个门槛 PID_TRACE_ON 判
    #    「算不算压线」就够了，没必要再为每一路发一次 GetTraceV2I2CState。
    #    这一条把每周期 7 次 I2C 事务直接砍掉，控制周期缩短近一半。
    if not use_trace():
        return 100 if on_line(i) else 0
    if PID_TRACE_ANALOG != 1 or not _trace_ok:
        return 100 if on_line(i) else 0
    v = trace_black(i)
    if v < PID_TRACE_ON:
        return 0
    return v

def line_on(i):
    # 「第 i 路是否压线」的统一入口，给路口判断用
    #   模拟值有效 -> 用黑度判，0 次 I2C
    #   否则       -> 退回二值 on_line()，1 次 I2C
    #   和 read_black() 用的是同一套判据，不会出现「重心法认为压了、路口判断认为没压」
    if use_trace() and PID_TRACE_ANALOG == 1 and _trace_ok:
        return trace_black(i) >= PID_TRACE_ON
    return on_line(i)

# ---------------- 电机死区：限幅 → 补偿 → 再限幅 ----------------
def dead_zone(sp):
    sp = max(-100.0, min(100.0, sp))
    if PID_DEADZONE <= 0:
        return int(sp)
    if -0.5 < sp < 0.5:
        return 0
    sign = 1 if sp > 0 else -1
    # 线性重映射：把 [0,100] 拉伸映射到 [死区,100]，保住全量程，增益略降
    a = PID_DEADZONE + abs(sp) * (100.0 - PID_DEADZONE) / 100.0
    return sign * int(min(100.0, a))

# ---------------- 增益速度自适应（官方 goline 同款思路） ----------------
def gain_speed(turn, sp):
    # 速度越快，同样的偏差需要越大的修正量（车跑偏得更快，慢修正跟不上）
    #   官方： turn × (速度 + 100 + 4×转向速度) × G10/17000
    #   这里： turn × 速度 / 基准速度   —— 基准速度时系数正好 1，手感不变
    #   PID_GAIN_SP = 0 时原样返回（默认关闭）
    if PID_GAIN_SP <= 0 or sp <= 0:
        return turn
    return turn * (sp / PID_GAIN_SP)

# ---------------- 大偏差自动降速（直角弯 / 急弯） ----------------
def slow_speed(sp, err, derr=0.0):
    # 误差小（直线、缓弯）-> 系数 1.0，速度原样，手感不变
    # 误差大（直角弯、脱线）-> 基础速度线性降到 PID_SLOW_MIN 倍
    #   降速后「差速不变、前进变慢」，转弯半径同比变小，直角才拐得过去
    # 只对 ±100 量纲（循迹卡 / 示教过的 4 光电）调用；
    # 未示教的 4 光电误差是原始光值差（几百~几千），量纲对不上，不参与降速。
    #
    # derr = 本拍误差 - 上拍误差（可选，不传就等于关掉前馈）
    #   弯道前馈：err 与 derr 同号 = |err| 还在变大 = 正在进弯，
    #   这时用「|err| + |derr|×PID_SLOW_LEAD」当等效误差，提前进入减速区。
    #   err 与 derr 反号（在收敛）或 derr=0 时不做任何放大，速度按原样恢复。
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
    # 保底：原速度本来就高于下限时才抬，避免低速调试时被反向上调
    if PID_SLOW_FLOOR > 0 and r < PID_SLOW_FLOOR and PID_SLOW_FLOOR < sp:
        r = PID_SLOW_FLOOR
    return r

# ---------------- 路口缓冲期 ----------------
#  过路口后的一小段周期里，横线会把误差瞬间拉到 0 或者直接翻转：
#  积分会乱攒、D 项会猛拽一下，车就在路口后面画个 S 才回到主线上。
#  缓冲期内「不累积分、不算 D」，等车重新咬住主线再恢复正常。
_junc_quiet = 0

# ---------------- 上一块路口停停在哪种路口上 ----------------
#  1 左 / 2 右 / 3 T / 0 没有（刚启动、或者上一块带 +冲出）
#  只用来判断「连着两块选同一种路口」时要不要先把车开出当前路口，
#  详见 PID_JUNC_LEAVE 那段注释。
_junc_stop = 0

def junc_quiet_set():
    # 确认路口时调用：开启缓冲期（PID_JUNC_QUIET 个巡线周期）
    global _junc_quiet
    _junc_quiet = PID_JUNC_QUIET

def junc_quiet_tick():
    # 每个巡线周期调用一次：返回 True = 本周期在缓冲期内
    global _junc_quiet
    if _junc_quiet > 0:
        _junc_quiet = _junc_quiet - 1
        return True
    return False

# ---------------- 匀加速 / 匀减速 ----------------
def ramp(cur, want_sp, remain, v_enc_now):
    # 按「剩余距离」算本周期目标速度（官方线性减速律 + 匀加速）
    #   cur      : 当前命令速度（速度单位，可带符号）
    #   want_sp  : 目标速度（与 cur 同向）
    #   remain   : 剩余编码值（正数）
    #   v_enc_now: 刚过去这一周期实测走过的编码值（编码值/周期）
    # 返回本周期应该命令的速度（速度单位）
    creep = PID_STOP_V * PID_ENC_RATE           # 蠕行速度换算成 编码值/周期
    if remain <= 10.0 * (v_enc_now - creep) and v_enc_now > creep:
        # ---- 减速区：官方线性律 v = remain/10 + 蠕行 ----
        want = (remain / 10.0 + creep) / PID_ENC_RATE   # 换算回速度单位
        if want > math.fabs(want_sp):
            want = math.fabs(want_sp)          # 不许超过用户给的目标速度
        if cur < 0:
            want = -want
        # 单周期最多降 PID_DEC：防编码值跳变时速度被砍得太猛
        if want > cur:
            if want > cur + PID_DEC:
                want = cur + PID_DEC
        else:
            if want < cur - PID_DEC:
                want = cur - PID_DEC
        return want
    # ---- 加速/巡航区：每周期 +PID_ACC 逼近期望速度 ----
    # 命令已经稳定（巡航）时用实测标定「速度1=多少编码值/周期」。
    # 故意不在加速段测：电机有惯性，命令刚加上去时实际速度没跟上，
    # 测出来会偏小（偏小 = 减速偏晚 = 停点偏晚），等巡航时再测最准。
    if math.fabs(cur - want_sp) < 0.5:
        rate_learn(v_enc_now, cur)
    if cur < want_sp:
        return min(want_sp, cur + PID_ACC)
    if cur > want_sp:
        return max(want_sp, cur - PID_DEC)
    return cur

def rate_learn(v_enc, spd):
    # 用「实测每周期编码增量 / 当前命令速度」标定 PID_ENC_RATE
    #   v_enc: 刚过去这一周期实际走过的编码值（wheel_dist 的增量）
    #   spd  : 当前命令速度（只在稳定巡航时调用；加速/减速段测到的是瞬态值，不准）
    # 停点明显偏早/偏晚时，也可以把 PID_ENC_AUTO 改成 0，手动填 PID_ENC_RATE
    global PID_ENC_RATE
    if PID_ENC_AUTO != 1:
        return
    if spd >= 5 and v_enc > 0:
        r = v_enc / spd
        if 0.05 < r < 1000.0:                   # 合理区间，防野值把标定带跑偏
            PID_ENC_RATE = PID_ENC_RATE * 0.7 + r * 0.3

# ---------------- 电池电压补偿 ----------------
def enc_rate_init(mi):
    # 编码值标定尺：每种电机「第一次用到」时装一次初始值，之后不再覆盖，
    # 这样 PID_ENC_AUTO 自动标定学到的值能一直保留。
    #   mi 传 -1 表示自己读一次 E005（apply_param 里已经读过了就直接传进来）
    global PID_ENC_RATE
    if PID_ENC_TAB_ON != 1:
        return
    if mi < 0:
        mi = motor_idx()
    if _enc_inited[mi] == 0:
        PID_ENC_RATE = PID_ENC_RATE_TAB[mi]
        _enc_inited[mi] = 1

def volt_update():
    # 每个动作开始前调一次（读电压很便宜，官方也是每个动作读一次）。
    # 长时间连续巡线（比如整张地图一遍过）可以每隔几百个周期再调一次。
    # 顺便在这里装载编码值标定尺：volt_update 是「每个动作开头都会走」的
    # 公共入口，走距离 / 巡线 / 转编码值 / 对齐 全都会经过，挂这里最省事。
    global PID_VOLT_K
    v = rcu.GetInVotage()
    if v > 0:
        PID_VOLT_K = PID_VOLT_REF / v
    mode_refresh()
    enc_rate_init(-1)

def geo_save():
    # 把几何参数写进控制器，转角度 / 航向估计 / 「数据测试」的「显示角度」共用：
    #   E008 = 轮距（mm，整数）—— 权威地址；没填时这里写入默认 120（120mm = 12cm）
    #   E017 = 轮径 ×10（0.1cm）
    #   E016 = 轮距（mm，同 E008 的镜像，只写不读，兼容旧版「显示角度」）
    # 写的是 wheel_b() / wheel_d() 的**实际生效值**，所以「E008 手填」和默认 12.0
    # 最后都收敛到同一个数。
    # 「初始化」积木会调一次；写不进去也不影响巡线，所以不报警。
    b = int(wheel_b() * 10.0 + 0.5)
    rcu.SetData(PID_WHEEL_B_ADDR, b)
    rcu.SetData(16, b)
    rcu.SetData(PID_WHEEL_D_ADDR, int(wheel_d() * 10.0 + 0.5))

# ---------------- 速度控制（电压补偿 + 限幅 + 写电机） ----------------
def speed_control(spl, spr):
    # 先乘电压补偿系数再限幅：电池掉压时自动加大功率，实际速度保持恒定
    spl = max(-100, min(100, spl * PID_VOLT_K))
    spr = max(-100, min(100, spr * PID_VOLT_K))
    motor.SetMotor(1, int(spl))
    motor.SetMotor(2, int(spr))

# ---------------- 走过的距离：两轮编码绝对值的平均 ----------------
def wheel_dist():
    # 为什么不只读左轮、也不用带符号平均：
    #   1) 巡线走的是曲线，外侧轮比内侧轮多走一截。只看左轮的话，
    #      一直左转时左轮是内侧 -> 提前停；一直右转时左轮是外侧 -> 晚停。
    #      两轮平均才对应车身中心真正走过的路径。
    #   2) 单轮打滑 / 卡住时，另一轮的读数会把平均值撑起来，
    #      不会出现「左轮卡住 -> 永远等不到目标 -> while 死循环」。
    #   3) 取绝对值而不是带符号：满舵修正时内侧轮会短暂反转，
    #      带符号相加会把这段反转抵掉，原地打转时甚至恒等于 0，
    #      又变成死循环。取绝对值后，只要有轮在转，距离就会增长。
    # 转弯用 turn_bmz，它要的是「任意一轮转够」，不适用这个，所以它单独保留。
    return (math.fabs(motor.GetMotorCode(1)) + math.fabs(motor.GetMotorCode(2))) / 2.0

# ---------------- 虚线 / 断线缺口容错 ----------------
#  两个巡线核心（循迹卡 / 4 光电）共用这一套状态：
#    丢线后的前 PID_GAP_MM 毫米内 -> 直行等线（不算真脱线、不累积分、不算 D）
#    超过距离或时间 -> 交回老行为（沿最后方向满舵找线）
_gap_on  = [0]        # 1 = 正在按缺口处理（直行等线）
_gap_bad = [0]        # 1 = 这次丢线已判成真脱线（等重新见线才清）
_wide_t = [-999.0]    # 最近一次见到宽图案（>=PID_WIDE_N 路同时压线）的时刻
_wide_sign = [0]      # 宽图案偏向哪一侧（同误差符号）：拐角方向，0 = 未定
_piv_dir = 0          # 拐角原地转方向（同误差符号），0 = 不在原地转
_piv_t0 = [0.0]       # 开始原地转的时刻
_piv_l0 = [None]      # 原地转开始时的左轮编码
_piv_r0 = [None]      # 原地转开始时的右轮编码
_piv_ang = [0.0]      # 原地转已转过的角度（rad，左转为正）
_corner_t = [-999.0]  # 最近一次确认拐角方向的时刻（降速窗口）
_gap_d0  = [0.0]      # 开始缺口时的 wheel_dist()
_gap_t0  = [0.0]      # 开始缺口时的时刻
_gap_soft = [0]       # 1 = 刚重新压到线，还在软修正窗口里
_gap_soft_d0 = [0.0]  # 软修正开始时的 wheel_dist()
_gap_near_ok = [0]    # 1 = 见过「线在正中」（误差 <= PID_GAP_SMALL）
_gap_near_d  = [0.0]  # 最近一次「线在正中」时的 wheel_dist()
_dash_until_d = [0.0] # 虚线模式保持到 wheel_dist() 超过这个值（0 = 不在虚线模式）
_dash_until_t = [0.0] # 虚线模式保持到 time.time() 超过这个时刻（时间兜底）

_head_est = [0.0]     # 相对「最近一次对正」的航向估计（rad），两轮编码差累加
_head_l0  = [None]
_head_r0  = [None]
_head_k   = [None]    # 编码差 -> 航向(rad) 的换算系数（每拍用，缓存一次算好）

def head_reset():
    _head_est[0] = 0.0
    _head_l0[0] = None
    _head_r0[0] = None
    _head_k[0] = None

def head_tick():
    # 用两轮编码差累计航向变化：右轮多走 = 左转（正），左轮多走 = 右转（负）
    cl = motor.GetMotorCode(1)
    cr = motor.GetMotorCode(2)
    if _head_l0[0] is None:
        _head_l0[0] = cl
        _head_r0[0] = cr
        return
    dl = cl - _head_l0[0]
    dr = cr - _head_r0[0]
    _head_l0[0] = cl
    _head_r0[0] = cr
    if _head_k[0] is None:
        b_mm = wheel_b() * 10.0
        if b_mm > 1.0:
            # wheel_d() 单位是 cm，先换成 mm 再除轮距（mm），否则航向估计小 10 倍
            _head_k[0] = (math.pi * wheel_d() * 10.0 / enc_cpr()) / b_mm
        else:
            _head_k[0] = 0.0
    v = _head_est[0] + (dr - dl) * _head_k[0]
    if v > PID_HEAD_MAX:
        v = PID_HEAD_MAX
    elif v < -PID_HEAD_MAX:
        v = -PID_HEAD_MAX
    _head_est[0] = v

def head_anchor(err, derr, e_lim, de_lim):
    # 线在正中、且误差没在变（车没横着走）-> 此刻航向和线平行，把基准清零
    if math.fabs(err) <= e_lim and math.fabs(derr) <= de_lim:
        _head_est[0] = 0.0

def head_damp(out, sgn):
    # 虚线模式：按航向偏差反向给一点修正，压住「无阻尼来回摆」
    #   sgn：两套核心的输出符号约定不同（4 光电 out<0 = 右转，循迹卡 out>0 = 右转）
    #   阻尼项限幅 PID_DASH_H_MAX：航向估计万一被弯道带偏，也不会猛拽方向
    if PID_DASH_HK <= 0.0 or _dash_until_d[0] <= 0.0:
        return out
    d = PID_DASH_HK * math.degrees(_head_est[0])
    if d > PID_DASH_H_MAX:
        d = PID_DASH_H_MAX
    elif d < -PID_DASH_H_MAX:
        d = -PID_DASH_H_MAX
    return out + sgn * d

def gap_reset():
    global _piv_dir
    _wide_t[0] = -999.0
    _wide_sign[0] = 0
    _piv_dir = 0
    _piv_t0[0] = 0.0
    _piv_l0[0] = None
    _piv_r0[0] = None
    _piv_ang[0] = 0.0
    _corner_t[0] = -999.0
    _gap_on[0] = 0
    _gap_bad[0] = 0
    _gap_soft[0] = 0
    _gap_near_ok[0] = 0
    _dash_until_d[0] = 0.0
    _dash_until_t[0] = 0.0
    head_reset()

def gap_seen_small(err, lim):
    # 压线且误差很小 -> 记下「线在正中」的位置（判断缺口还是弯道用）
    if math.fabs(err) <= lim:
        _gap_near_ok[0] = 1
        _gap_near_d[0] = wheel_dist()

def gap_clear():
    # 重新压到线：结束这次缺口 / 脱线状态，并开启一小段「软修正」
    #   ★ 只有「按缺口直行过」才开软修正；_gap_bad=1（判定不是缺口，比如直角弯
    #     丢线）重新压线时不能限幅误差，否则拐弯拐不动
    if _gap_on[0] == 1:
        _gap_soft[0] = 1
        _gap_soft_d0[0] = wheel_dist()
    _gap_on[0] = 0
    _gap_bad[0] = 0

def gap_limit():
    # PID_GAP_MM 换算成编码值（wheel_dist 的单位）
    return PID_GAP_MM / 10.0 * enc_cpr() / (math.pi * wheel_d())

def gap_soft_on():
    # 是否还在「刚重新压线」的软修正窗口里（走完 PID_GAP_SOFT_MM 就退出）
    if _gap_soft[0] == 0:
        return False
    lim = PID_GAP_SOFT_MM / 10.0 * enc_cpr() / (math.pi * wheel_d())
    if wheel_dist() - _gap_soft_d0[0] > lim:
        _gap_soft[0] = 0
        return False
    return True

def gap_wait():
    # 当前这一拍「读不到线」能不能按虚线缺口处理（直行等线）
    #   返回 True = 直行等线；False = 按老行为满舵找线
    if PID_GAP_EN != 1:
        return False
    if _gap_bad[0] == 1:
        return False
    if _gap_on[0] == 0:
        # 刚开始丢线：如果最近一直在弯道里（误差大、很久没见「线在正中」），
        # 说明线是从侧面滑出去的，不做缺口容错，直接满舵找线。
        if _gap_near_ok[0] == 1:
            near = PID_GAP_NEAR_MM / 10.0 * enc_cpr() / (math.pi * wheel_d())
            if wheel_dist() - _gap_near_d[0] > near:
                _gap_bad[0] = 1
                return False
        _gap_on[0] = 1
        _gap_d0[0] = wheel_dist()
        _gap_t0[0] = time.time()
    if wheel_dist() - _gap_d0[0] > gap_limit():
        _gap_on[0] = 0
        _gap_bad[0] = 1
        return False
    if time.time() - _gap_t0[0] > PID_GAP_T:
        _gap_on[0] = 0
        _gap_bad[0] = 1
        return False
    # 确认是虚线缺口：刷新「虚线模式」保持距离 / 时间（之后自动降增益）
    _dash_until_d[0] = wheel_dist() + PID_DASH_HOLD_MM / 10.0 * enc_cpr() / (math.pi * wheel_d())
    _dash_until_t[0] = time.time() + PID_DASH_HOLD_T
    return True

# ---------------- 4 光电：差值巡线（P3 - P2），带 P / I / D 三项 ----------------
#  示教过 -> 误差归一化到 ±100（cz_normed_ready()），黑白线同号、不用对调左右轮，
#           增益自动用循迹卡那一组；脱线时沿最后方向满舵找线
#  没示教 -> 二值差 ×100（每路用自己控制器里的阈值），量纲同样是 ±100，
#           所以两种情况下增益和左右轮方向都一致，不需要按线色特判
_cz_last_err  = 0.0
_cz_integral  = 0.0
_cz_first     = True
_cz_last_sign = 0
_cz_was_lost  = False

def chai_zhi_reset():
    global _cz_last_err, _cz_integral, _cz_first, _cz_last_sign, _cz_was_lost
    _cz_last_err  = 0.0
    _cz_integral  = 0.0
    _cz_first     = True
    _cz_last_sign = 0
    _cz_was_lost  = False
    _cz_lost_n[0] = 0
    _cz_both[0] = 0
    _cz_soft_prev[0] = 0
    gap_reset()

def cz_error():
    # 4 光电巡线误差，量纲统一 ±100（可以直接套「同电机 + 循迹卡」那组增益）
    #   示教数据可用 -> 归一化连续误差
    #   示教数据不可用（没学过 / 混用不同款光电被 cz_load 剔掉）-> 二值差
    n3 = cz_norm(3)
    n2 = cz_norm(2)
    if n3 is not None and n2 is not None:
        PID_CZ_MODE[0] = 0
        return (n3 - n2) * 100.0, True
    # ★ 不再退回「原始光值差」。
    #   混用 BE-1146（灵敏度低）和 BE-1158（改进版）时，两路白底读数本身
    #   就能差 2000 以上，这个差值跟线在哪毫无关系，是恒定偏差 ->
    #   PID 输出恒定 -> 车一直朝一个方向转圈，看起来就像「扫不到线」。
    #   改用二值差：每路用自己控制器里的阈值（场地学习是逐路写的），
    #   混用也不受影响，方向永远是对的。
    #   符号约定和归一化一致：P2 压线 = 线在左 = 正。
    PID_CZ_MODE[0] = 1
    a = 0
    if on_line(2):
        a = a + 1
    if on_line(3):
        a = a - 1
    return (a * 100.0, True)

def cz_sat(i):
    # 第 i 路光值是否贴到量程边界（官方 tuoxianjiance 的脱线口径：e<2 || e>254）
    v = sensor.GetLightSensor(i)
    return v <= PID_CZ_SAT_LO or v >= PID_CZ_SAT_HI

def cz_lost():
    # 4 光电脱线判据，两层：
    #   1) 「压线 + 底色」两步示教都做过 -> 用归一化值判（最准，
    #      能分清「线正好夹在 P2/P3 中间」和「真脱线」，不会误判）
    #   2) 没示教 / 示教数据不可信 -> 用官方的饱和判据兜底：
    #      两路都贴到同一端量程 = 两路都看不到有效反射 = 脱线。
    #      这样没示教的车也有脱线保护，不会两路都读不到线时还直着跑出去。
    #      注意：要求「同一端」而不是「各自饱和」，避免一路全黑一路全白时误判。
    #      如果白底本来就读到量程边界（4 光电常见），把 PID_CZ_SAT_HI 调大。
    n2 = cz_norm(2)
    n3 = cz_norm(3)
    if n2 is not None and n3 is not None:
        if n2 <= PID_CZ_LOST or n3 <= PID_CZ_LOST:
            return False
        # 归一化说两路都离线，还要实际光值确实贴在底色端才认。
        # ★ 混用不同款光电时，弱的那一路归一化范围会被压窄（比如只到 0.62），
        #   0.6 的脱线门槛正好落在里面 -> 时不时误判脱线 -> 满舵朝一边转圈。
        #   加一道实际值复核，宁可漏判（直着跑出去）也不要误判（原地转圈）。
        return cz_near_bg(2) and cz_near_bg(3)
    a = sensor.GetLightSensor(2)
    b = sensor.GetLightSensor(3)
    if a <= PID_CZ_SAT_LO and b <= PID_CZ_SAT_LO:
        return True
    return a >= PID_CZ_SAT_HI and b >= PID_CZ_SAT_HI

def cz_near_bg(i):
    # 这一路的实际光值是否真的贴在「底色端」：离底色值不到黑白差的 PID_CZ_BG_TOL
    #   黑线：底色是高值；白线：底色是低值。
    #   统一成 (v - 底色) / (底色 - 压线) > -TOL，两种线都适用。
    line_v = PID_CZ_LINE[i - 1]
    bg_v = PID_CZ_BG[i - 1]
    if line_v < 0 or bg_v < 0:
        return True                  # 没有示教数据就不拦，交给饱和判据
    span = bg_v - line_v
    if -50 < span < 50:
        return True
    return (sensor.GetLightSensor(i) - bg_v) / span > -PID_CZ_BG_TOL

def cz_lost_confirm():
    # 连续 PID_CZ_LOST_N 拍才算真脱线。
    # 单拍光值抖动（反光、线边缘）不该让车立刻满舵甩出去 —— 那正是「转圈」的来源。
    if cz_lost():
        _cz_lost_n[0] = _cz_lost_n[0] + 1
        if _cz_lost_n[0] > 60000:
            _cz_lost_n[0] = 60000
    else:
        _cz_lost_n[0] = 0
    return _cz_lost_n[0] >= PID_CZ_LOST_N

def chai_zhi_xun_xian_once(su_du):
    # 4 光电差值巡线，跑一个周期
    global _cz_last_err, _cz_integral, _cz_first, _cz_last_sign, _cz_was_lost
    head_tick()
    apply_param()                # 按 E005 + E007 装载当前生效的 Kp / Ki / Kd
    var_wu_cha_zhi, cz_normed = cz_error()
    quiet = junc_quiet_tick()    # 路口缓冲期内：不累积分、不算 D

    # ---- 脱线检测：先数连续丢线拍数（和原来的 cz_lost_confirm 一样）----
    lost_now = cz_lost()
    if lost_now:
        _cz_lost_n[0] = _cz_lost_n[0] + 1
        if _cz_lost_n[0] > 60000:
            _cz_lost_n[0] = 60000
    else:
        _cz_lost_n[0] = 0

    # ---- 虚线边缘保护（仅归一化模式）----
    #   线本来压在 P2/P3 正中（两路都压线），这一拍突然只剩一路压线、另一路
    #   整路掉到底色 —— 这是车斜着压上虚线边界时两路探头沿前进方向错位
    #   造成的假误差，不是真的跑偏（真跑偏一拍挪不了好几毫米）。
    #   这一拍按缺口处理：直行、不算 D、进虚线模式，别被假误差拽歪。
    edge = False
    e2 = cz_norm(2) if cz_normed else None
    e3 = cz_norm(3) if cz_normed else None
    if e2 is not None and e3 is not None and not lost_now and not quiet:
        both = (e2 <= PID_CZ_EDGE_ON and e3 <= PID_CZ_EDGE_ON)
        if _cz_both[0] == 1 and not both and (e2 >= PID_CZ_EDGE_OFF or e3 >= PID_CZ_EDGE_OFF):
            # 直角弯 / 横线（不在虚线模式时）：最外侧还压着线（横线横跨阵列）->
            #   不是虚线边缘假误差，不按缺口直行（不然会在弯角处直行冲出去）
            if _dash_until_d[0] > 0.0 or not (on_line(1) or on_line(4)):
                edge = True
        _cz_both[0] = 1 if both else 0
    else:
        _cz_both[0] = 0

    is_gap = False
    soft = False
    gap_mode = False
    if edge:
        gap_wait()               # 刷进虚线模式，这一拍必按直行处理（不算真丢线，不对航向基准）
        gap_mode = True
    elif lost_now:
        # 直角弯 / 横线（不在虚线模式时）：P2/P3 离线，但最外侧还压着线（横线横跨阵列）->
        #   不是虚线缺口，按脱线满舵找线（不然会直行冲过弯角）
        if _gap_on[0] == 0 and _dash_until_d[0] <= 0.0 and (on_line(1) or on_line(4)):
            _gap_bad[0] = 1
            gap_mode = False
        else:
            gap_mode = gap_wait()
    if gap_mode:
        # ---- 虚线缺口：直行等线，不按脱线满舵 ----
        #   25mm 线段 + 25mm 间隔的虚线每一段间隔都会整排读不到线，
        #   这里两轮同速直行，下一段线压上来时再交给 PID 修正。
        var_wu_cha_zhi = 0.0
        var_zhuan_dong_su_du = 0.0
        now_lost = True
        is_gap = True
        _cz_integral = 0.0
    elif _cz_lost_n[0] >= PID_CZ_LOST_N:
        # ---- 真脱线：沿最后一次误差的方向满舵去找线（和循迹卡分支一致）----
        # 4 光电原来没有脱线检测：两路都读到背景时差值趋 0，车会直着跑出去
        if _cz_last_sign > 0:
            var_zhuan_dong_su_du = float(PID_MAX_OUT)
        elif _cz_last_sign < 0:
            var_zhuan_dong_su_du = float(-PID_MAX_OUT)
        else:
            var_zhuan_dong_su_du = 0.0
        now_lost = True
        # 脱线期间冻结积分，防止积分爆掉
    else:
        soft = False
        if not lost_now:
            gap_clear()
            # 刚重新压线的一小段：误差限幅（虚线边缘歪着压上来时误差会突然满量程）
            soft = gap_soft_on()
            if soft:
                if var_wu_cha_zhi > PID_GAP_SOFT_ERR:
                    var_wu_cha_zhi = PID_GAP_SOFT_ERR
                elif var_wu_cha_zhi < -PID_GAP_SOFT_ERR:
                    var_wu_cha_zhi = -PID_GAP_SOFT_ERR
            gap_seen_small(var_wu_cha_zhi, PID_GAP_SMALL_4)
            head_anchor(var_wu_cha_zhi, var_wu_cha_zhi - _cz_last_err, PID_HEAD_ANCHOR_E4, PID_HEAD_ANCHOR_DE4)
        # ---- I 项：同号才累加，反号清零（官方同款，防积分饱和）----
        #   路口缓冲期内整个跳过：横线会把误差瞬间拉平，
        #   这时候累加进来的积分是假的，只会让车在路口后面晃
        if not quiet:
            if var_wu_cha_zhi * _cz_last_err > 0:
                lim = PID_I_N_LIMIT if cz_normed else PID_I4_LIMIT
                _cz_integral = _cz_integral + var_wu_cha_zhi
                if _cz_integral > lim:
                    _cz_integral = lim
                elif _cz_integral < -lim:
                    _cz_integral = -lim
            else:
                _cz_integral = 0.0

        # ---- D 项：误差的变化率；第一次调用 / 刚找回线 / 路口缓冲期内跳过 ----
        if quiet or _cz_first or _cz_was_lost or soft or _cz_soft_prev[0] == 1:
            var_wei_fen = 0.0
        else:
            var_wei_fen = var_wu_cha_zhi - _cz_last_err
            if _dash_until_d[0] > 0.0:
                if var_wei_fen > PID_DASH_D_MAX:
                    var_wei_fen = PID_DASH_D_MAX
                elif var_wei_fen < -PID_DASH_D_MAX:
                    var_wei_fen = -PID_DASH_D_MAX

        var_zhuan_dong_su_du = (var_wu_cha_zhi * PID_KP
                                + _cz_integral * PID_KI
                                + var_wei_fen * PID_KD)

        # 速度自适应：高速时按比例放大修正量（PID_GAIN_SP = 0 时不做任何事）
        var_zhuan_dong_su_du = gain_speed(var_zhuan_dong_su_du, su_du)

        # 限幅：4 光电的误差是 ±100 量纲，和循迹卡一致，Kp 也是 0.8 那一档。
        # 万一「设置PID」积木里填了个量级不对的值（比如把 Kp 填成 8），
        # 修正量会瞬间到上千，车直接原地打转。这里统一按 PID_MAX_OUT 封顶，
        # 正常参数下根本碰不到。
        var_zhuan_dong_su_du = max(-PID_MAX_OUT, min(PID_MAX_OUT, var_zhuan_dong_su_du))

        # 记录误差方向，供脱线时决定往哪边满舵找线
        if var_wu_cha_zhi > PID_SIGN_TH:
            _cz_last_sign = 1
        elif var_wu_cha_zhi < -PID_SIGN_TH:
            _cz_last_sign = -1
        now_lost = False

    # ---- 输出 ----
    # 大偏差降速：只对「归一化连续误差」做。
    #   二值兜底时误差只有 -100 / 0 / +100 三档，没有中间值，
    #   拿它算降速会让速度在全速和最低速之间来回跳（车一顿一顿的）。
    if cz_normed and PID_CZ_MODE[0] == 0:
        if quiet or _cz_first or _cz_was_lost or now_lost:
            derr = 0.0
        else:
            derr = var_wu_cha_zhi - _cz_last_err
        su_du = slow_speed(su_du, var_wu_cha_zhi, derr)
    # ---- 输出 ----
    # ★ 这里只有一种符号约定，不再按线色对调左右轮。
    #   以前是「没标定 + 白线 -> 对调」，因为那时没标定走的是原始光值差，
    #   白线压线处光值高、误差整体反相。现在 cz_error() 的兜底改成了
    #   二值差 ×100（P2 压线 = +100 = 线在左），符号和归一化完全一致，
    #   白线黑线都一样 —— 那个对调分支已经永远走不到，而且一旦走到就是反的
    #   （白线会朝线的反方向拐），所以直接删掉。
    var_zhuan_dong_su_du = head_damp(var_zhuan_dong_su_du, -1.0)
    var_zhuan_dong_su_du = max(-PID_MAX_OUT, min(PID_MAX_OUT, var_zhuan_dong_su_du))
    speed_control(dead_zone(su_du - var_zhuan_dong_su_du),
                  dead_zone(su_du + var_zhuan_dong_su_du))

    _cz_last_err = var_wu_cha_zhi
    _cz_first = False
    _cz_was_lost = now_lost
    _cz_soft_prev[0] = 1 if (soft or is_gap or now_lost) else 0
    return var_zhuan_dong_su_du

# ---------------- 循迹卡：重心法巡线核心：跑一个周期 ----------------
_pid_integral  = 0.0
_pid_last_err  = 0.0
_pid_last_sign = 0
_pid_was_lost  = False
_pid_first     = True
_pid_soft_prev = [0]   # 上一拍是否在软修正/缺口里（出窗口第一拍跳过 D）

def pid_reset():
    global _pid_integral, _pid_last_err, _pid_last_sign, _pid_was_lost, _pid_first
    _pid_integral  = 0.0
    _pid_last_err  = 0.0
    _pid_last_sign = 0
    _pid_was_lost  = False
    _pid_first     = True
    _pid_soft_prev[0] = 0
    chai_zhi_reset()

def xunxian_once(speed=None):
    # 巡线一次：读一次传感器 → 算一次 PID → 输出一次速度
    #   4 光电 -> 差值法（chai_zhi_xun_xian_once）
    #   循迹卡 -> 重心法（下面这段）
    global _pid_integral, _pid_last_err, _pid_last_sign, _pid_was_lost, _pid_first
    global _piv_dir, _wide_t

    if speed is None:
        speed = PID_BASE

    if not use_trace():
        # 差值法内部自己会 apply_param()，这里不要再调一次，
        # 否则 4 光电每个周期要白白多读一轮 E005 / E007
        return chai_zhi_xun_xian_once(speed)

    head_tick()
    apply_param()                # 按 E005 + E007 装载当前生效的 Kp / Ki / Kd
    quiet = junc_quiet_tick()    # 路口缓冲期内：不累积分、不算 D
    if _piv_dir != 0 and _piv_l0[0] is not None and _head_k[0] is not None:
        # 原地转已转过的角度：按左右轮编码差累计（左转为正）
        _cl = motor.GetMotorCode(1)
        _cr = motor.GetMotorCode(2)
        _piv_ang[0] = _piv_ang[0] + (_cr - _piv_r0[0] - (_cl - _piv_l0[0])) * _head_k[0]
        _piv_l0[0] = _cl
        _piv_r0[0] = _cr

    # 本周期只判一次压线电平，后面 7 次 read_black / 路口判断都复用这个结果
    refresh_level()
    if PID_TRACE_ANALOG == 1:
        trace_refresh()      # 再读一遍 7 路模拟值，给重心法做连续加权

    n = 7
    w = PID_W7

    sum_v = 0.0
    sum_w = 0.0
    for i in range(n):
        v = read_black(i + 1)
        sum_v += v
        sum_w += v * w[i]

    is_gap = False
    soft = False
    # 宽图案（锐角弯）：多路同时压线 = 出线斜着扫过阵列
    nfull = 0
    for i in range(1, 8):
        if read_black(i) >= 50:
            nfull = nfull + 1
    if time.time() - _wide_t[0] > PID_WIDE_T:
        _wide_sign[0] = 0
    if nfull >= PID_WIDE_N and not quiet:
        _wide_t[0] = time.time()
        if _wide_sign[0] == 0:
            # 方向只在这串宽图案里第一次偏差够大时锁定：
            #   前置探头扫过拐角时重心会从一侧甩到另一侧，不能跟着改方向
            ec = sum_w / sum_v * 33.0
            if ec > PID_CORNER_ERR:
                _wide_sign[0] = 1
            elif ec < -PID_CORNER_ERR:
                _wide_sign[0] = -1
            if _wide_sign[0] != 0 and math.fabs(ec) >= PID_CORNER_SP_ERR:
                _corner_t[0] = time.time()
    corner_loss = False
    if sum_v < PID_MIN_SUM or (sum_v < PID_GAP_SEE and (_gap_on[0] == 1 or _dash_until_d[0] > 0.0)):
        # 直角弯 / 横线（不在虚线模式时）：丢线时最外侧（第 1 / 第 7 路）还压着线
        #   （横线横跨阵列），或者丢线前误差已经很大（线是从阵列边缘滑出去的）->
        #   不是虚线缺口，按脱线满舵找线（不然会直行冲过弯角）
        # 锐角弯：刚见过宽图案就整排丢线 -> 出线从阵列滑出去了，不是虚线缺口
        #   （虚线丢线前线是窄的、居中的），按拐角脱线处理
        if _gap_on[0] == 0 and _dash_until_d[0] <= 0.0 and (
                read_black(1) > 0 or read_black(7) > 0
                or math.fabs(_pid_last_err) > PID_GAP_TURN_ERR
                or time.time() - _wide_t[0] <= PID_WIDE_T):
            _gap_bad[0] = 1
            gap_mode = False
            if (time.time() - _wide_t[0] <= PID_WIDE_T and (_wide_sign[0] != 0 or _pid_last_sign != 0)
                    and math.fabs(_pid_last_err) <= PID_GAP_TURN_ERR):
                corner_loss = True
        else:
            gap_mode = gap_wait()
    else:
        gap_mode = False
    if gap_mode:
        # ---- 虚线缺口：直行等线（不按脱线满舵）----
        #   25mm 线段 + 25mm 间隔的虚线每一段间隔都会整排读不到线，
        #   这里两轮同速直行，下一段线压上来时再交给 PID 修正。
        error = 0.0
        now_lost = True
        is_gap = True
        _pid_integral = 0.0
    elif sum_v < PID_MIN_SUM:
        # ---- 脱线：沿最后一次的方向给满舵去找线 ----
        if corner_loss or _piv_dir != 0:
            # 锐角弯拐角脱线：原地转找线，方向 = 拐角方向（宽图案偏向一侧）
            if _piv_dir == 0:
                _piv_dir = _wide_sign[0] if _wide_sign[0] != 0 else _pid_last_sign
                _piv_t0[0] = time.time()
                _piv_l0[0] = motor.GetMotorCode(1)
                _piv_r0[0] = motor.GetMotorCode(2)
                _piv_ang[0] = 0.0
            if _piv_dir != 0:
                sg = 1.0 if _piv_dir > 0 else -1.0
                speed_control(dead_zone(sg * PID_PIVOT_SP), dead_zone(-sg * PID_PIVOT_SP))
                _pid_integral = 0.0
                _pid_last_err = 0.0
                _pid_was_lost = True
                _pid_soft_prev[0] = 1
                _pid_first = False
                return 0.0
        if _pid_last_sign > 0:
            error = 100.0
        elif _pid_last_sign < 0:
            error = -100.0
        else:
            error = 0.0
        now_lost = True
    else:
        gap_clear()
        # ---- 压线：加权平均求连续偏差 ----
        error = sum_w / sum_v * 33.0
        now_lost = False
        if _piv_dir != 0:
            # 原地转时看到线：线回到阵列中间才交回 PID（或转够角度/超时兜底）
            done = False
            if _piv_ang[0] >= PID_PIVOT_ANG * math.pi / 180.0 or time.time() - _piv_t0[0] > PID_PIVOT_MAX:
                done = True
            elif (time.time() - _piv_t0[0] >= PID_PIVOT_MIN and math.fabs(error) <= PID_PIVOT_CTR
                    and sum_v >= PID_GAP_SEE):
                done = True
            if done:
                _piv_dir = 0
                _wide_sign[0] = 0
                _wide_t[0] = -999.0
            else:
                sg = 1.0 if _piv_dir > 0 else -1.0
                speed_control(dead_zone(sg * PID_PIVOT_SP), dead_zone(-sg * PID_PIVOT_SP))
                _pid_integral = 0.0
                _pid_last_err = error
                _pid_was_lost = True
                _pid_soft_prev[0] = 1
                _pid_first = False
                return error
        # 刚重新压线的一小段：误差限幅（虚线边缘歪着压上来时误差会突然很大）
        soft = gap_soft_on()
        if soft:
            error = max(-PID_GAP_SOFT_ERR, min(PID_GAP_SOFT_ERR, error))
        if sum_v >= PID_GAP_SEE:
            gap_seen_small(error, PID_GAP_SMALL)
            head_anchor(error, error - _pid_last_err, PID_HEAD_ANCHOR_E, PID_HEAD_ANCHOR_DE)
        if error > PID_SIGN_TH:
            _pid_last_sign = 1
        elif error < -PID_SIGN_TH:
            _pid_last_sign = -1

    if not now_lost and not quiet:
        # 脱线期间冻结积分；同号才累加，反号清零（官方同款，防积分饱和）
        # 路口缓冲期内同样不累加：横线把误差拉平后累加进来的是假积分
        if error * _pid_last_err > 0:
            _pid_integral = max(-1000.0, min(1000.0, _pid_integral + error))
        else:
            _pid_integral = 0.0

    if is_gap or soft or quiet or _pid_first or _pid_soft_prev[0] == 1 or (_pid_was_lost and not now_lost):
        # 第一次运行 / 刚重新入线 / 路口缓冲期 / 虚线缺口：跳过这一次 D
        # 否则 error 从 0 突跳到几十，D 项会被瞬间拉到满舵，把车猛地拽一下
        d_term = 0.0
        skip_d = True
    else:
        if _dash_until_d[0] > 0.0:
            de = error - _pid_last_err
            if de > PID_DASH_D_MAX:
                de = PID_DASH_D_MAX
            elif de < -PID_DASH_D_MAX:
                de = -PID_DASH_D_MAX
            d_term = PID_KD * de
        else:
            d_term = PID_KD * (error - _pid_last_err)
        skip_d = False
    _pid_first = False

    out = PID_KP * error + PID_KI * _pid_integral + d_term
    # 大偏差降速（直角弯）：差速不变、前进变慢
    #   前馈用误差变化率：正在进弯（误差还在涨）时提前降速，出弯更早恢复。
    #   上面跳过 D 的那几种情况误差会跳变，前馈一并不做。
    if skip_d or now_lost:
        derr = 0.0
    else:
        derr = error - _pid_last_err
    speed = slow_speed(speed, error, derr)
    if PID_CORNER_SP > 0 and time.time() - _corner_t[0] <= PID_CORNER_T and speed > PID_CORNER_SP:
        speed = float(PID_CORNER_SP)
    out = gain_speed(out, speed)          # 速度自适应（PID_GAIN_SP = 0 时不变）
    out = head_damp(out, 1.0)
    out = max(-PID_MAX_OUT, min(PID_MAX_OUT, out))

    speed_control(dead_zone(speed + out), dead_zone(speed - out))

    _pid_last_err = error
    _pid_was_lost = now_lost
    _pid_soft_prev[0] = 1 if (soft or is_gap or now_lost) else 0
    return error

# ---------------- 路口判断 ----------------
#   基础路口只有三种： 1 左路口   2 右路口   3 T路口
#   （积木里的 4/5/6 是同三种 + 冲出，在 xunxian_stop_junction 里换算回 1/2/3）
#   判定依据是「最外侧那几路是否压线」：
#       左路口 -> 最左侧压线、最右侧不压线（有支线往左分出）
#       右路口 -> 最右侧压线、最左侧不压线
#       T路口  -> 两侧同时压线（横线穿过）
#   PID_JUNC_EDGE 控制「最外侧连续几路压线才算」，默认 1（最灵敏）
#   另外要求「正中心那一路压线」：真路口 = 横线 + 主线同时存在；
#   虚线段整体偏到一侧时，最外侧虽然压线，但正中心是空的（线段偏出去了），
#   这时候不是路口。只靠最外侧判据会把虚线误判成路口，车一到虚线就停。
def junction_detect(jtype):
    # ★ 短路判定：先看「必须压线」的那一侧，不成立就立刻返回。
    #   这个函数每个巡线周期都要跑一次，而直道上（99% 的周期）最外侧两路是空的。
    #   原来的写法不管在哪都要先把左右两侧读满（4 路）再判，
    #   现在直道上 jtype=1/2/3 都只读 1 路就返回 —— 一拍省 3 次模拟量读取。
    #   判定结果和原来完全一致，只是把「与」的求值顺序改了。
    n = 7 if use_trace() else 4
    k = PID_JUNC_EDGE
    if k < 1:
        k = 1
    if k > n // 2:
        k = n // 2
    if jtype < 1 or jtype > 3:
        return False
    # 第 1 步：要判的那种路口，主侧必须压线
    if jtype == 1 or jtype == 3:
        for i in range(k):
            if not line_on(i + 1):
                return False        # 最左边第 i+1 路没压线，不可能是左 / T
    if jtype == 2:
        for i in range(k):
            if not line_on(n - i):
                return False        # 最右边第 i+1 路没压线，不可能是右路口
    # 第 2 步：主线是否还在。真路口 = 横线 + 主线同时存在，主线一定压在阵列正中心；
    #   虚线段整体偏到一侧时，最外侧虽然压线，但正中心是空的
    #  （线段偏出去了，车正压在段沿上），这时候不是路口。
    #   只靠最外侧判据会把虚线误判成路口，车一到虚线就停。
    if n >= 7:
        if not line_on(4):
            return False
    else:
        if not (line_on(2) or line_on(3)):
            return False
    # 第 3 步：另一侧。
    #   ★ 这里的口径是「连续 k 路**都**压线才算这一侧有支线」，
    #     所以「另一侧没有支线」= 这 k 路里至少有 1 路没压线，
    #     不是「一路都没压线」—— PID_JUNC_EDGE 改成 2 时两者差别很大。
    if jtype == 1:
        for i in range(k):
            if not line_on(n - i):
                return True         # 右侧不是全压 -> 只是往左分支
        return False                # 右侧也全压 -> 是 T
    if jtype == 2:
        for i in range(k):
            if not line_on(i + 1):
                return True
        return False
    for i in range(k):
        if not line_on(n - i):
            return False
    return True

# ---------------- 卡死报警：双短声（官方「滴滴」= 卡住，但不会卡死） ----------------
def _stall_beep():
    rcu.SetInBeep(1)
    rcu.SetWaitForTime(0.05)
    rcu.SetInBeep(0)
    rcu.SetWaitForTime(0.05)
    rcu.SetInBeep(1)
    rcu.SetWaitForTime(0.05)
    rcu.SetInBeep(0)

def _junc_beep():
    # 找到路口的提示音：短促一声
    #   和 _stall_beep 的「双短声」区分开，听感上一声 = 认到路口，两声 = 出问题了
    rcu.SetInBeep(1)
    rcu.SetWaitForTime(PID_JUNC_BEEP_T)
    rcu.SetInBeep(0)

def _junc_leave(jtype, speed):
    # 车正压着 jtype 路口时，先巡线开出去，直到连续 PID_JUNC_LEAVE_HOLD 拍
    # 都判定「不在这个路口」为止。返回 True = 确实开出去过（调用方要 pid_reset）。
    #
    # 解决的就是「连着两块『巡线遇路口停』选同一种路口，同一个路口被消耗两次」：
    #   第一块停在右路口 -> 车还压在横线上 -> 第二块一进循环路口判定就成立 ->
    #   攒够 PID_JUNC_HOLD 拍又「停」一次，车几乎没动。
    #
    # 先原地确认再开车：单拍噪声（模拟值抖动）不该让车白跑一段。
    #   ★ 每确认一拍都要先刷新传感器：循迹卡走模拟值时 line_on() 读的是
    #     trace_refresh() 缓存的那 7 个值，不刷新的话「连续三拍」其实是同一拍
    #     数据重复判了三次，去抖等于没做。4 光电本来就是现读，不受影响。
    # 出不去（线太宽 / 传感器一直报压线）就双短声放行，交给后面的正常检测，
    #   最坏情况退回老行为，不会把比赛卡死在这里。
    hit = 0
    for i in range(PID_JUNC_HOLD * 3):
        if use_trace() and PID_TRACE_ANALOG == 1:
            trace_refresh()          # 让这一拍的 7 路模拟值是新的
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
    t0 = time.time()
    d_last = wheel_dist()
    t_move = t0
    guard = 0
    while True:
        xunxian_once(speed)
        guard = guard + 1
        if junction_detect(jtype):
            gone = 0            # 还在路口上：重新数
        else:
            gone = gone + 1
            if gone >= PID_JUNC_LEAVE_HOLD:
                return True     # 连续几拍都不在路口了，算真出来了
        # 保险丝 1：时间上限（线特别宽 / 传感器一直报压线）
        if PID_JUNC_LEAVE_MAX > 0 and time.time() - t0 >= PID_JUNC_LEAVE_MAX:
            _stall_beep()
            return True
        # 保险丝 2：真的卡住了（编码值不增长），和走距离 / 巡线用的是同一套口径。
        #   ★ 不能拿 PID_GO_TIMEOUT 当「时间上限」用 —— 那会把「慢速但正常在走」
        #     的车也判成卡住。这里必须看编码值有没有前进。
        if PID_GO_TIMEOUT > 0:
            d = wheel_dist()
            if d > d_last + 0.5:
                d_last = d
                t_move = time.time()
            elif time.time() - t_move > PID_GO_TIMEOUT:
                _stall_beep()
                return True
        # 保险丝 3：两个开关都被填成 0 时的硬上限，保证不会死循环
        if guard > 20000:
            _stall_beep()
            return True

# ---------------- 巡线封装 ----------------
def run_straight_bmz(speed, bmp):
    # 纯直行 bmp 个编码值（不巡线）
    #   bmp > 0 -> 笔直前进     bmp < 0 -> 笔直倒退     bmp = 0 -> 不动
    # 用 dead_zone() 是为了和巡线时的等效基础速度一致
    # speed = 0 必须挡住：电机不转 -> 编码永远不增加 -> while 死循环
    # 带停滞保护：编码值连续 PID_GO_TIMEOUT 秒没增长 -> 双短声报警后退出，
    #   不会因为轮子被绊住把「冲出」卡死在这里
    if bmp == 0 or speed == 0:
        return
    volt_update()
    sign = 1 if bmp > 0 else -1
    v = sign * dead_zone(abs(speed))
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    last_dist = 0.0
    t0 = time.time()
    while wheel_dist() < math.fabs(bmp):
        speed_control(v, v)
        if PID_GO_TIMEOUT > 0:
            d = wheel_dist()
            if d > last_dist:
                last_dist = d
                t0 = time.time()
            elif time.time() - t0 > PID_GO_TIMEOUT:
                _stall_beep()
                break

def xunxian_stop_junction(speed, jtype, adjust=0, align=0):
    # 巡线，遇到 jtype 路口后停车
    # jtype : 1 左路口 / 2 右路口 / 3 T路口
    #         4 左路口+冲出 / 5 右路口+冲出 / 6 T路口+冲出
    # adjust: 调整的编码值（默认 0，可正可负）
    #         不带冲出 -> 停稳（并对齐）之后直接微调：正数前进、负数后退
    #                    （不用先冲出再倒回来，一步到位）
    #         带冲出   -> 冲出距离 = E006 + adjust
    # align : 停稳之后要不要摆正车身（0 不需要 / 1 左对齐 / 2 右对齐 / 3 两侧都对齐）
    #         只对「不带冲出」的路口有效：+冲出 时车已经离开横线，没法对齐。
    #         顺序是「停车 -> 对齐 -> 调整编码值」：
    #           对齐是原地转，车中心不动，所以不影响后面 adjust 的距离精度。
    #         对不上（车不在横线上 / 转满还没对上）会双短声，但程序继续往下走。
    # 停车序列（找到路口后固定动作）：
    #   可选反相制动 -> 两轮速度置 0 -> 按速度溜停 -> 鸣笛
    # 巡线类积木只支持正速度：
    #   倒退巡线时左右轮的修正方向是反的（车尾朝前），PID 会越修越偏。
    #   速度 <= 0 直接返回，避免用户填负数后车乱跑或空转卡死。
    global _junc_stop
    if speed <= 0:
        return
    # jtype 来自下拉菜单，正常生成的是整数 1~6。
    # 这里仍然 int() + 范围校验：
    #   万一平台把下拉值当字符串传进来，不 int() 的话下面 jtype > 3 会直接报错；
    #   万一是非法值，junction_detect() 永远返回 False，外层 while True 会一直跑下去。
    jtype = int(jtype)
    if jtype < 1 or jtype > 6:
        return
    align = int(align)
    if align < 0 or align > 3:
        align = 0
    volt_update()
    pid_reset()
    out_flag = 0
    if jtype > 3:
        out_flag = 1
        jtype = jtype - 3
    # ---- 连着两块选同一种路口：先把车开出当前路口 ----
    # 上一块就停在这个路口上（_junc_stop == jtype），而且现在还压着，
    # 说明这一块要的是「下一个」同类型路口，不是脚下这一个。
    # 先开出去，效果和用「+冲出」一样；不带这一步的话车会原地再停一次。
    if PID_JUNC_LEAVE == 1 and _junc_stop == jtype:
        if _junc_leave(jtype, speed):
            pid_reset()      # 开出去这段的积分 / D 项不带进正式巡线
    _junc_stop = 0           # 消费掉，避免影响后面的判断
    # 找到路口立刻退出巡线循环：不再「开过路口区域」，
    # 停点就是压线那一刻的车身位置，横线正中间，不冲过线。
    # PID_JUNC_HOLD：累计命中这么多周期才算真路口。
    #   虚线段偏到一侧造成的误判只持续一两个周期，挡得住；
    #   真路口是连续的横线，会持续命中，不受影响（最多晚两周期停）。
    #   ★ 漏一拍不直接清零，只减 1：车在横线上时模拟值本来就会抖，
    #     命中-漏一拍-命中 这种节奏如果清零，计数永远到不了 3，
    #     车会压着横线继续往前开 —— 这正是「路口偶尔停不下来」的典型原因。
    #     衰减 -1 之后，真路口（命中率 2/3 以上）稳定能攒够；
    #     虚线（段-空-段交替）每段 +1 再 -1，净增长 0，照样挡得住。
    # 卡死保护：编码值连续 PID_GO_TIMEOUT 秒没增长 -> 双短声报警后退出，
    #   不会因为轮子被绊住 / 电机堵转转把比赛卡死在这里（官方同款防卡死）。
    hold = 0
    last_dist = wheel_dist()
    t0 = time.time()
    while True:
        xunxian_once(speed)
        if junction_detect(jtype):
            hold = hold + 1
            if hold >= PID_JUNC_HOLD:
                junc_quiet_set()    # 过路口后开缓冲期：后面几拍不累积分、不算 D
                break
        elif hold > 0:
            hold = hold - 1
        if PID_GO_TIMEOUT > 0:
            d = wheel_dist()
            if d > last_dist:
                last_dist = d
                t0 = time.time()
            elif time.time() - t0 > PID_GO_TIMEOUT:
                _stall_beep()
                speed_control(0, 0)
                _junc_stop = 0      # 卡住了，别让下一块误以为「正停在路口上」
                return
    # ---- 确认路口的那一拍 ----
    # PID_JUNC_BEEP = 1：立刻停车 + 短鸣一声「滴」。
    #   先停车再鸣，提示音对应的就是「发现路口」那一拍的车身位置，
    #   不会因为鸣笛期间电机还按上一拍速度转而多滑一小段。
    #   带 +冲出 时也是先响再冲：听到「滴」= 路口已认到，接下来要冲了，
    #   而不是等冲完、停稳才听见 —— 那时候车早就跑过路口了。
    if PID_JUNC_BEEP == 1:
        speed_control(0, 0)
        _junc_beep()
    if out_flag == 1:
        # 带冲出：检测到路口后笔直冲出 E006 + adjust
        run_straight_bmz(speed, rcu.GetData(PID_OUT_ADDR) + adjust)
    # 停车序列：可选反相制动 -> 归 0 -> 按速度溜停
    if PID_BRAKE == 1:
        speed_control(-20, -20)
        rcu.SetWaitForTime(0.03)
    speed_control(0, 0)
    if PID_JUNC_BEEP == 1:
        # 提示音已经在「确认路口」时响过，这里只负责等车溜停，不再响第二次
        rcu.SetWaitForTime(speed * PID_STOP_SETTLE)
    else:
        # 老行为：停稳时鸣笛，鸣笛时长就是溜停时长（官方同款）
        rcu.SetInBeep(1)
        rcu.SetWaitForTime(speed * PID_STOP_SETTLE)
        rcu.SetInBeep(0)
    if out_flag == 0 and align != 0:
        # 停稳之后先摆正车身，再走距离微调（+冲出 时车已离开横线，跳过）
        #   align_line 内部会 speed_control(0, 0) 停车，失败时自己双短声；
        #   返回值不影响后续流程 —— 对不上也照旧执行 adjust，不改变原有行为。
        align_line(align, 0, 0)
    if out_flag == 0 and adjust != 0:
        # 停稳之后的距离微调：正数笔直前进、负数笔直后退
        run_straight_bmz(speed, adjust)
        speed_control(0, 0)
        rcu.SetWaitForTime(0.1)
    # ---- 记下「这一块停在哪种路口上」----
    # 下一块如果又选同一种路口，就知道要先把车开出去（见 PID_JUNC_LEAVE）。
    #   +冲出 -> 车已经越过路口，记 0，下一块正常找下一个
    #   不带冲出 -> 记下类型，车正压着这个路口
    if out_flag == 1:
        _junc_stop = 0
    else:
        _junc_stop = jtype

def xunxian_distance(speed, bmp):
    # 巡线走 bmp 个编码值（bmp 只取绝对值，负数也当正数）
    # 速度只支持正数：倒退巡线时左右修正方向是反的，会越走越偏
    # speed <= 0 也必须挡住：车不动 -> 编码不变 -> while 死循环
    # 带匀加匀减（ramp）和卡死保护，和「走距离」一致
    target = math.fabs(bmp)
    if target == 0 or speed <= 0:
        return
    volt_update()
    pid_reset()
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    cur = 0.0
    last_dist = wheel_dist()
    t0 = time.time()
    while True:
        d = wheel_dist()
        if d >= target:
            break
        # ★ step 必须是无条件算出来的「本周期增量」，last_dist 也要无条件推进。
        #   以前这两行都写在 if PID_GO_TIMEOUT > 0 里面：
        #   一旦把停滞保护关掉（填 0），last_dist 就永远停在初值，
        #   step 变成「累计距离」而不是「本周期走了多少」，
        #   ramp() 的减速判据 remain <= 10*(step-creep) 会在第一拍就成立，
        #   结果起步直接全速（失去匀加速）—— 起步打滑，巡线一起步就丢线。
        step = d - last_dist
        last_dist = d
        if PID_GO_TIMEOUT > 0:
            if step > 0:
                t0 = time.time()        # 有进展 -> 重新计时
            elif time.time() - t0 > PID_GO_TIMEOUT:
                _stall_beep()
                break
        cur = ramp(cur, speed, target - d, step)
        xunxian_once(cur)
    motor.SetMotorStop(1)
    motor.SetMotorStop(2)
    rcu.SetWaitForTime(0.1)

def _lost_now():
    # 当前是不是脱线（巡线核心和「前冲」共用同一套判据）
    if use_trace():
        refresh_level()
        s = 0
        for i in range(1, 8):
            s = s + read_black(i)
        return s < PID_MIN_SUM
    return cz_lost()

def _lost_sign():
    # 最后一次「线在哪边」的方向记忆：>0 = 偏右，<0 = 偏左，0 = 没记录
    if use_trace():
        return _pid_last_sign
    return _cz_last_sign

def xunxian_shoot(speed, bmp):
    # 「巡线前冲」：沿线冲过 bmp 个编码值（官方 lineshoot 的思路）
    #   和「巡线距离」的区别只有一个，但很关键：
    #     冲过路口横线时两路都会短暂读不到线（脱线），
    #     「巡线距离」会沿最后方向满舵继续冲，容易斜着跑出去；
    #     这里改成「原地短扫把线找回来再接着冲」，位置不会跑偏。
    #   用途：需要穿过横线继续沿线走的场合（路口中间、赛道分叉口）。
    #   速度只支持正数（倒退巡线时左右修正方向是反的，会越走越偏）。
    target = math.fabs(bmp)
    if target == 0 or speed <= 0:
        return
    volt_update()
    pid_reset()
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    cur = 0.0
    last_dist = wheel_dist()
    t0 = time.time()
    while True:
        d = wheel_dist()
        if d >= target:
            break
        # step / last_dist 无条件推进，理由同 xunxian_distance 里的注释：
        #   挂在停滞保护的 if 里会让「关掉保护」等于「失去匀加速」
        step = d - last_dist
        last_dist = d
        if PID_GO_TIMEOUT > 0:
            if step > 0:
                t0 = time.time()
            elif time.time() - t0 > PID_GO_TIMEOUT:
                _stall_beep()
                break
        cur = ramp(cur, speed, target - d, step)
        if _lost_now():
            # 脱线：原地短扫找回（最多 PID_SHOOT_FIND 个编码值）
            sg = _lost_sign()
            find_line(2 if sg > 0 else 1, PID_FIND_SP, PID_SHOOT_FIND)
            pid_reset()             # 找回后重置，别带着旧积分 / 旧 D 猛拽一下
            continue                # 这一拍不巡线，下一拍重新判
        xunxian_once(cur)
    motor.SetMotorStop(1)
    motor.SetMotorStop(2)
    rcu.SetWaitForTime(0.1)

# ---------------- 转向 / 走直线 ----------------
def turn_ch(k):
    # k: 0 左转先到 / 1 左转后到 / 2 右转先到 / 3 右转后到
    if use_trace():
        return PID_TURN_7[k]
    return PID_TURN_4[k]

def wait_on_line(ch):
    # 原地转，直到第 ch 路压线
    #   返回 True = 等到了；False = 保险丝烧了（说明线不在这边 / 传感器没读上）
    n = 0
    while not on_line(ch):
        n = n + 1
        if n > PID_TURN_MAX:
            return False
    return True

def turn_settle_on():
    # 要不要做「转正段」：只有 4 光电 + 开关打开才做
    #   循迹卡 7 路间距小、分辨率高，两段判定已经够准，不掺和
    return PID_TURN_SETTLE == 1 and not use_trace()

def turn_settle(ch, nxt, spl, spr):
    # 「转到线」的转正段：换慢速继续往同一个方向转，把线推到阵列正中。
    #   ch  = 后到那一路（左转 P2 / 右转 P3）—— 线现在就压在这一路上
    #   nxt = 再往前一路（左转 P3 / 右转 P2）—— 线继续转就会压上它
    #   spl / spr = 转正段的左右轮速度（带正负，方向和转弯段一致）
    #   返回 True = 转正了；False = 到保险丝还没等到（停在原地，不报警）
    #
    #  停止条件用「ch 离开 **或** nxt 压上」两个，而不是只看 ch 离开：
    #    线窄时：线从 ch 移到 nxt，ch 离开的那一刻 nxt 刚好压上，两者同时成立；
    #    线宽时：线同时盖住 ch 和 nxt，nxt 会先压上，这时就该停了 ——
    #            只等 ch 离开会多转半条线宽，直接转过头。
    #    两个条件取「先到」，所以线窄线宽都停在中心附近。
    #
    #  为什么换慢速：
    #    转正段要的是「精确停在边界」，速度 40 时一个控制周期能转过好几度，
    #    很容易一下冲过头。降到 PID_TURN_SETTLE_SP(20) 后判得更细。
    n = 0
    while on_line(ch) and not on_line(nxt):
        speed_control(dead_zone(spl), dead_zone(spr))
        n = n + 1
        if n > PID_TURN_SETTLE_MAX:
            return False
    return True

def turn_left_line():
    # 左轮后退 + 右轮前进 -> 车身左转；线从最左侧扫入
    #   4 光电：等 P1 -> 等 P2 -> 慢速转到 P2 离开（线落到 P2/P3 边界 = 正中）
    #   循迹卡：等 ch1 -> 等 ch4 -> 停（不做转正段）
    volt_update()
    v = math.fabs(var_zhuan_wan_su_du)
    speed_control(dead_zone(v * (-1)), dead_zone(v))
    if wait_on_line(turn_ch(0)):
        if wait_on_line(turn_ch(1)):
            if turn_settle_on():
                s = math.fabs(PID_TURN_SETTLE_SP)
                turn_settle(turn_ch(1), 3, -s, s)    # ch = P2，再下一路 P3
    speed_control(0, 0)
    rcu.SetWaitForTime(0.1)

def turn_right_line():
    # 左轮前进 + 右轮后退 -> 车身右转
    #   4 光电：等 P4 -> 等 P3 -> 慢速转到 P3 离开（线落到 P2/P3 边界 = 正中）
    #   循迹卡：等 ch7 -> 等 ch4 -> 停
    volt_update()
    v = math.fabs(var_zhuan_wan_su_du)
    speed_control(dead_zone(v), dead_zone(v * (-1)))
    if wait_on_line(turn_ch(2)):
        if wait_on_line(turn_ch(3)):
            if turn_settle_on():
                s = math.fabs(PID_TURN_SETTLE_SP)
                turn_settle(turn_ch(3), 2, s, -s)    # ch = P3，再下一路 P2
    speed_control(0, 0)
    rcu.SetWaitForTime(0.1)

# ---------------- 对齐 / 扫线找线（官方 alighfun / shao 的简化版） ----------------
#  两者都是「原地慢转 + 盯着光电停」，只差目标和停止条件：
#    对齐 : 转到指定那一路（或两侧同时）压线 —— 在路口横线上把车身摆正
#    找线 : 转到任意一路压线 —— 脱线之后把线找回来
#  都带最大转角，转满就停 + 双短声，不会原地转到天荒地老。
#  转速故意压得很低（默认 25~30）：扫线是「边转边看」，
#  转太快会一下扫过头，明明线就在旁边却看不见。
def _edge_pair():
    # 最外侧两路的编号：循迹卡 1 / 7，4 光电 1 / 4
    if use_trace():
        return (1, 7)
    return (1, 4)

def _spin(spl, spr):
    # 原地转一拍（过死区 + 过电压补偿）
    speed_control(dead_zone(spl), dead_zone(spr))

def _see_line():
    # 任意一路压线 = 看见线了
    if use_trace():
        refresh_level()
        for i in range(1, 8):
            if on_line(i):
                return True
        return False
    return on_line(2) or on_line(3)

def find_line(dr, speed=0, limit=0):
    # 「扫线找线」：脱线之后原地慢转，直到重新见到线
    #   dr   : 1 = 向左找   2 = 向右找
    #   speed: 转速，0 = 用 PID_FIND_SP
    #   limit: 最大转角（编码值），0 = 用 PID_FIND_MAX
    #   返回 True = 找到了；False = 转满还没找到（已双短声）
    dr = int(dr)
    if speed <= 0:
        speed = PID_FIND_SP
    if limit <= 0:
        limit = PID_FIND_MAX
    if _see_line():
        return True                    # 已经在线上，不用扫
    volt_update()
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    v = math.fabs(speed)
    # 左转 = 左轮后退 + 右轮前进；右转反过来
    if dr == 1:
        spl, spr = -v, v
    else:
        spl, spr = v, -v
    last_dist = 0.0
    t0 = time.time()
    while wheel_dist() < limit:
        _spin(spl, spr)
        if _see_line():
            speed_control(0, 0)
            rcu.SetWaitForTime(0.05)
            return True
        # 停滞保护（和「走距离」「转角度」同一套口径）：
        #   编码值连续 PID_GO_TIMEOUT 秒没有增长 -> 车根本没转起来
        #   （电机堵转 / 轮子被卡 / 编码器线没插），再转下去只会耗到比赛结束。
        #   这里原来只有「最大转角」一条出口，编码器失效时是死循环。
        if PID_GO_TIMEOUT > 0:
            d = wheel_dist()
            if d > last_dist:
                last_dist = d
                t0 = time.time()
            elif time.time() - t0 > PID_GO_TIMEOUT:
                speed_control(0, 0)
                rcu.SetWaitForTime(0.05)
                _stall_beep()
                return False
    speed_control(0, 0)
    rcu.SetWaitForTime(0.05)
    _stall_beep()
    return False

def align_line(mode, speed=0, limit=0):
    # 「对齐」：原地慢转，把车身摆正到线上（官方 alighfun 的简化版）
    #   mode : 1 = 左侧对齐（最左一路压线）
    #          2 = 右侧对齐（最右一路压线）
    #          3 = 两侧对齐（最左 + 最右同时压线）—— 在路口横线上摆正车身用这个
    #   返回 True = 对上了；False = 转满还没对上（已双短声）
    #
    #  原理：探头阵列在车头、和车身纵轴垂直。车头往右偏时阵列左端离横线更近，
    #        会先碰到横线，于是出现「左压、右不压」；这时左转（左轮后退）就能转回来。
    #        所以规则就一句话：哪一侧已经压线，就往那一侧转（把车身拉回来）。
    #        ★ 这一句以前写成了「哪一侧没压线就往哪一侧转」，方向正好反了，
    #          两侧对齐时会越转越偏、一直转到转角上限然后双短声。
    #          现在按物理推导修正（几何仿真实测：8° -> 3.5°、15° -> 3.3° 收敛；
    #          反方向则 8° -> 37° 发散），并留了 PID_ALIGN_FLIP 供阵列装反时整体翻转。
    #
    #  ★ 关于「只对左边 / 只对右边」：这两个模式统一按「两侧都压线」执行。
    #    原因：纯数字量传感器下，单看一侧压不压线判不出车身往哪边歪 ——
    #      「左端压线」既可能是车头偏右（左端先碰到线），
    #      也可能是车头偏左但阵列已经越过横线（左端还压在线上）。
    #    两种情况的修正方向正好相反，靠一侧的信息无法区分。
    #    以前的写法是固定朝一侧转，几何仿真实测：车往反侧歪时会转 168°
    #    （-8° 转到 -176°）才碰到线，在赛道上等于把车掉了个头；
    #    朝正确一侧歪时又会在 0 拍直接返回 True，一下都不修正。
    #    改成两侧判据后，两个模式都只会往「更正」的方向收，最坏情况是
    #    「两侧都不在线上」直接放弃（返回 False + 双短声），不会掉头。
    mode = int(mode)
    if mode < 1 or mode > 3:
        return False
    if mode != 3:
        mode = 3
    if speed <= 0:
        speed = PID_ALIGN_SP
    if limit <= 0:
        limit = PID_ALIGN_MAX
    L, R = _edge_pair()
    volt_update()
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    v = math.fabs(speed)
    last_dist = 0.0
    t0 = time.time()
    while wheel_dist() < limit:
        if use_trace():
            refresh_level()
        l = on_line(L)
        r = on_line(R)
        if mode == 1 and l:
            break
        if mode == 2 and r:
            break
        if mode == 3 and l and r:
            break
        if mode == 3 and (not l) and (not r):
            # 两侧都不在线上：车根本不在横线上，原地转也转不出来
            speed_control(0, 0)
            rcu.SetWaitForTime(0.05)
            _stall_beep()
            return False
        # 停滞保护（和「走距离」「转角度」同一套口径）：
        #   编码值连续 PID_GO_TIMEOUT 秒没有增长 -> 车根本没转起来，转下去也白转。
        #   原来只有「最大转角」一条出口，编码器失效时是死循环。
        if PID_GO_TIMEOUT > 0:
            d = wheel_dist()
            if d > last_dist:
                last_dist = d
                t0 = time.time()
            elif time.time() - t0 > PID_GO_TIMEOUT:
                speed_control(0, 0)
                rcu.SetWaitForTime(0.05)
                _stall_beep()
                return False
        if mode == 1:
            go_left = True
        elif mode == 2:
            go_left = False
        else:
            # 两侧对齐：左侧已压线 = 车头偏右 = 往左转修正（往右转只会越转越偏）
            #   PID_ALIGN_FLIP = 1 整体反向，传感器阵列装反时用
            if PID_ALIGN_FLIP == 1:
                go_left = not l
            else:
                go_left = l
        if go_left:
            _spin(-v, v)
        else:
            _spin(v, -v)
    if use_trace():
        refresh_level()
    if mode == 1:
        ok = on_line(L)
    elif mode == 2:
        ok = on_line(R)
    else:
        ok = on_line(L) and on_line(R)
    speed_control(0, 0)
    rcu.SetWaitForTime(0.05)
    if not ok:
        _stall_beep()
    return ok

_go_stalled = False      # 上一次「走距离」是不是因为停滞保护提前退出的

def go_stalled():
    # 上一次「走距离」有没有卡住被强制结束。
    #   正常走完 -> False
    #   电机堵转 / 轮子被卡 / 编码器线没插上 -> True
    # 需要区分「没走到位」和「正常走到了」的时候可以用它。
    return _go_stalled

def go_straight(sp, bmp):
    # 走直线：用编码器差分做同步，走满 bmp 个编码值
    #   sp  > 0 -> 前进        sp  < 0 -> 后退（速度带符号，负号就是倒退）
    #   bmp 只取绝对值（跟原厂一致：编码只填正数，填了负数也当正数）
    # 匀加匀减：起步从 0 逐步加到 sp，到点前减到 PID_STOP_V 再停，几乎不过冲
    # 停滞保护：编码值连续 PID_GO_TIMEOUT 秒（默认 3 秒）没有增长，
    #   就判定车已经走不动了（电机堵转 / 轮子被卡 / 编码器没接上），
    #   立刻停车并返回，让主程序继续执行下一条积木，不会把整场比赛卡死在这里。
    #   只要车还在动，哪怕走得很慢也不会被这个保护打断。
    global _go_stalled
    target = math.fabs(bmp)
    if target == 0 or sp == 0:
        return
    sign = 1 if sp > 0 else -1
    sp = math.fabs(sp)
    volt_update()
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    _go_stalled = False
    last_dist = wheel_dist()
    t0 = time.time()
    cur = 0.0
    while True:
        d = wheel_dist()
        if d >= target:
            break                       # 走够了
        # ★ step / last_dist 无条件推进。
        #   原来写在 if PID_GO_TIMEOUT > 0 里，关掉停滞保护（填 0）后
        #   last_dist 不再更新，step 变成累计距离，ramp() 第一拍就判「该减速了」，
        #   起步直接全速 —— 匀加速失效，起步打滑。
        step = d - last_dist            # 刚过去这一周期走过的编码值
        last_dist = d
        if PID_GO_TIMEOUT > 0:
            if step > 0:
                t0 = time.time()        # 有进展 -> 重新计时
            elif time.time() - t0 > PID_GO_TIMEOUT:
                _go_stalled = True      # 停滞超时 -> 双短声报警后跳出，下面照常停车
                _stall_beep()
                break
        cur = ramp(cur, sp, target - d, step)
        left = math.fabs(motor.GetMotorCode(1))
        right = math.fabs(motor.GetMotorCode(2))
        diff = left - right
        left_speed = cur - diff * 0.3
        right_speed = cur + diff * 0.3
        left_speed = max(0, min(cur * 1.2, left_speed))
        right_speed = max(0, min(cur * 1.2, right_speed))
        # sign 只在这里乘上去：同步逻辑全用正数算，最后整体翻方向
        speed_control(dead_zone(sign * left_speed), dead_zone(sign * right_speed))
    motor.SetMotorStop(1)
    motor.SetMotorStop(2)
    rcu.SetWaitForTime(0.1)

# ---------------- 转角度（开环：只数编码值，不装陀螺仪） ----------------
#  名字和官方固件的动作函数 turn_angle.c 对齐：官方那版靠 G 参数给轮径轮距，
#  这里换成 E004（轮胎类型）+ PID_WHEEL_B（轮距），减速律用的还是同一条 ramp()。
def tire_idx():
    # E004：2 = 大轮胎「7020」Φ70；1 / 0 / 没填 = 小轮胎「6525」Φ65
    #   和 E005 / E007 一样是「控制器上填一次、程序不用改」的配置地址
    if rcu.GetData(PID_TIRE_ADDR) == PID_TIRE_BIG:
        return 1
    return 0

def wheel_d():
    # 当前生效的轮径（cm），两级取值：
    #   1) E017 有合法值（3.0 ~ 20.0 cm）-> 直接用（换非标轮胎 / 磨薄了只改这一处）
    #   2) E017 没填或脏数据             -> 按 E004 轮胎类型查 PID_WHEEL_D_TAB
    # geo_save() 会把这里算出的结果回写 E017，所以「初始化」跑过一次之后
    # E017 一定是个合法值，「数据测试」读它就行，两边不会再各存一份表。
    v = rcu.GetData(PID_WHEEL_D_ADDR)
    if PID_WHEEL_D_MIN <= v <= PID_WHEEL_D_MAX:
        return v / 10.0
    return PID_WHEEL_D_TAB[tire_idx()]

def wheel_b():
    # 当前生效的轮距（cm），单级取值：
    #   E008 存的是**毫米**（mm）整数，在 60 ~ 400 mm（6.0 ~ 40.0 cm）内 -> 除以 10 换成 cm
    #   E008 没填 / 脏数据 -> 回退 PID_WHEEL_B（12.0 cm）
    # 「初始化」会把生效值回写 E008，所以跑过一次之后 E008 一定是合法值，
    # 控制器上直接改 E008 即可（转角度 / 航向估计 / 显示角度 一起变）。
    v = rcu.GetData(PID_WHEEL_B_ADDR)
    if PID_WHEEL_B_MIN <= v <= PID_WHEEL_B_MAX:
        return v / 10.0
    return PID_WHEEL_B

def enc_cpr():
    # 每圈编码值：按 E005 选（白红 / 小型 360，灰红 2048）
    #   灰红的编码器密 5.7 倍，用错会让转角度差 5.7 倍，所以必须跟着电机类型走
    mi = motor_idx()
    if mi < 0 or mi > 2:
        mi = 0
    return PID_ENC_CPR_TAB[mi]

def turn_counts(angle, mode):
    # 车体转角（度）-> 驱动轮要走的编码值
    #   mode 0 = 双轮转（绕车身中心，半径 B/2）
    #   mode 1 = 左单轮转（绕右轮，半径 B）
    #   mode 2 = 右单轮转（绕左轮，半径 B）
    # 只算绝对值，方向由 turn_angle() 决定
    a = math.fabs(angle)
    if a > 180.0:
        a = 180.0
    b = wheel_b()                                        # E008 优先，否则默认 12.0
    r = b / 2.0
    if mode == 1 or mode == 2:
        r = b
    d = wheel_d()                                        # E017 优先，否则 E004 选表
    if d <= 0.1 or r <= 0.0:
        return 0
    arc = a * math.pi / 180.0 * r                        # 驱动轮要走的弧长 cm
    n = arc / (math.pi * d) * enc_cpr()                  # 弧长 / 轮周长 = 圈数 -> 编码值
    n = n * PID_TURN_TRIM
    if n < 0.0:
        return 0
    return int(n + 0.5)

def turn_angle(angle, mode, speed=0):
    # 「转角度」积木：转到指定角度（-180 ~ +180），正数 = 右转（顺时针，从上往下看）
    #   mode 0 双轮转：左轮正 / 右轮反，车身绕自己中心转（最常用）
    #   mode 1 左单轮：只转左轮，车头绕右轮画弧（右转时左轮正转）
    #   mode 2 右单轮：只转右轮，车头绕左轮画弧（右转时右轮反转）
    # 开环控制：没有陀螺仪，全靠编码值。所以
    #   · 地面打滑 / 轮子空转 -> 转不够（垫子软、轮子磨平更明显）
    #   · 轮径不对 -> 检查 E017（手填的轮径），没填再看 E004（1 小轮胎 / 2 大轮胎）
    #   · 轮距不对 / 整体偏多偏少 -> 先调 PID_WHEEL_B，再用 PID_TURN_TRIM 整体缩放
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
        # 短转：速度按「目标编码值」给，别一脚油门冲过头。
        #   counts/周期 ≈ 速度 × PID_ENC_RATE，按「整段至少 6 个周期」反推速度，
        #   比直接砍一半更准（10 度和 70 度需要的速度差很多）。
        sp2 = n / (6.0 * PID_ENC_RATE)
        if sp2 < sp:
            sp = sp2
    if sp < PID_STOP_V:
        sp = PID_STOP_V               # 再慢就落在死区里，电机不转 -> while 死循环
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

def turn_bmz(spl, spr, bmp):
    # 左右轮以不同速度转，任意一轮走满 bmp 个编码值就停
    #   spl / spr 可以填负数（那就是反转），bmp 只取绝对值
    # 带匀加匀减：高速转小角度时不会冲到停不下来（原来匀速转到点，必过冲）
    # 这里故意不用 wheel_dist()：
    #   原地转时两轮一正一负，平均会互相抵消（甚至恒等于 0），永远停不下来。
    #   转弯要的是「外侧轮转够了」，所以取两轮里较大的那个。
    # 两轮都为 0 时必须挡住：车不动 -> 编码不变 -> while 死循环
    # 停滞保护：编码值连续 PID_GO_TIMEOUT 秒（默认 3 秒）没有增长，
    #   就判定车转不动了（电机堵转 / 轮子顶住 / 编码器没接上 / 车身卡在道具上），
    #   双短声报警后停车退出，让主程序继续走下一条积木，不会把整场比赛卡死。
    #   只要车还在转，哪怕转得很慢也不会被这个保护打断（和 go_straight 同一套逻辑）。
    target = math.fabs(bmp)
    if target == 0 or (spl == 0 and spr == 0):
        return
    volt_update()
    motor.SetMotorCode(1)
    motor.SetMotorCode(2)
    # 也要过 dead_zone：如果用户填的速度落在电机死区里（比如死区 10、速度填 5），
    # dead_zone() 会把它线性抬到死区以上，所以电机一定会转 —— 这条由 dead_zone 兜住。
    prev1 = 0.0
    prev2 = 0.0
    prev_gone = 0.0
    t0 = time.time()
    while True:
        c1 = math.fabs(motor.GetMotorCode(1))
        c2 = math.fabs(motor.GetMotorCode(2))
        gone = c1 if c1 > c2 else c2
        if gone > target:
            break
        # ★ 停滞判断放在取 step 之前，且用「历史最大值」比，避免两轮交替抖动时误判
        if gone > prev_gone:
            prev_gone = gone
            t0 = time.time()            # 有进展 -> 重新计时
        elif PID_GO_TIMEOUT > 0 and time.time() - t0 > PID_GO_TIMEOUT:
            _stall_beep()               # 双短声报警，下面照常停车
            break
        step = gone - (prev1 if prev1 > prev2 else prev2)   # 本周期走过的编码值
        prev1 = c1
        prev2 = c2
        remain = target - gone
        # 左右轮各自按剩余量减速（ramp 保持原方向；某一轮速度为 0 时会被钳在 0）
        sl = ramp(spl, spl, remain, step)
        sr = ramp(spr, spr, remain, step)
        # ★ 两轮等速反向（原地转）时强制等幅：
        #   ramp() 里藏着一次 rate_learn，会改全局 PID_ENC_RATE —— 第二次调用用的
        #   已经是新值，于是左右两轮会差出「一个周期」的量（实测目标 166 时差 20 个
        #   编码值）。差一个周期 = 车身多转 5%、还整体平移一厘米，原地转就不「原地」了。
        #   这里取两边绝对值大的当公共幅值，保证严格对称。
        #   只在 spl == -spr 时生效，所以「左 50 右 -30」这类正常转弯不受影响。
        if spl == -spr:
            m = math.fabs(sl)
            if math.fabs(sr) > m:
                m = math.fabs(sr)
            sl = m if spl > 0 else -m
            sr = m if spr > 0 else -m
        if sl == spl and sr == spr:
            # 本轮没被减速律改动（还在匀速段）-> 用实测标定「速度1=多少编码值/周期」
            rate_learn(step, max(math.fabs(spl), math.fabs(spr)))
        speed_control(dead_zone(sl), dead_zone(sr))
    motor.SetMotorStop(1)
    motor.SetMotorStop(2)
    rcu.SetWaitForTime(0.1)

# ---------------- 不用积木也能用的几个提示 ----------------
# 编码值清空 :  motor.SetMotorCode(1) ; motor.SetMotorCode(2)
# 蜂鸣器     :  rcu.SetInBeep(1) ; rcu.SetWaitForTime(0.1) ; rcu.SetInBeep(0)
# 读电机类型 :  E005 = 1 白红 / 2 灰红 / 3 红色小型
#                if rcu.GetData(5) == 3:      # 3 = 红色小型电机 BE-3579
# 读阵列类型 :  if rcu.GetData(7) == 7:      # E007 = 7 表示用循迹卡
# 改 PID 参数 :  直接改上面的 PID_KP_TAB / PID_KI_TAB / PID_KD_TAB 六组表即可
#                下标 = 电机序号*2 + 阵列序号
#                [0]白红+4光电 [1]白红+循迹卡
#                [2]灰红+4光电 [3]灰红+循迹卡
#                [4]小型+4光电 [5]小型+循迹卡
#                4 光电示教之后误差归一化，实际用的是同一电机的循迹卡那一列
# 编码值标定尺: PID_ENC_RATE_TAB = [2.0, 11.4, 1.6]  # 白红 / 灰红 / 小型
#                灰红每圈 2048 个编码值（白红只有 360），沿用 2.0 会冲过停点
#                每种电机第一次用到时装一次初始值，之后由 PID_ENC_AUTO 自动标定
#                想全部退回 2.0：PID_ENC_TAB_ON = 0
# 手动覆盖   :  set_pid_override(0.8, 0, 1.6)   # 「设置PID Kp Ki Kd」积木生成的就是这一行
#                注意：这一组值对 4 光电和循迹卡同时生效
#                想回到六组默认表：clear_pid_override()
# 改巡线颜色 :  set_line_color(0)               # 0 = 白线，1 = 黑线
#                「初始化 巡线颜色」积木生成的就是这一行
# 4 光电标定:  正常做法——用「数据测试」扩展的「场地学习」扫一遍（车在黑白线之间
#                来回移动），它把中点写进传感器阈值、黑白差写进 E011~E014，断电不丢。
#                本扩展的「初始化」会自动调 cz_load() 读回来：
#                    压线光值 = 中点 -/+ 黑白差/2   （黑线减、白线加）
#                不想用读回的值：把 PID_CZ_SAVED 改成 0。
#                没装「数据测试」扩展时，也可以直接在程序里手写（不用积木）：
#                    learn_cz(0) 底色光值（车放白底/黑底上）
#                    learn_cz(1) 压线光值（2、3 路探头压在线上）
#                两步都做过 -> 压线判断 / 巡线误差归一化 / 脱线检测全部启用
#                黑白差小于 PID_CZ_LEARN_MIN(100) 时这次标定作废并双短声，
#                防止车没摆正就按，把记住的好数据覆盖成垃圾（填 0 关掉检查）
# 电压补偿   :  volt_update()   每个动作开头已自动调用
#                新电池时读一次 rcu.GetInVotage()，把值填到 PID_VOLT_REF
# 匀加匀减   :  ramp(cur, want, remain, v_now)  已被 走距离/巡线距离/转编码值 使用
#                减速走官方线性律（ remain/10 + 蠕行速度 ），到点正好减到 PID_STOP_V
#                嫌起步肉，调 PID_ACC；停点偏早/偏晚，调 PID_ENC_RATE（或看自动标定）
#                标定尺 PID_ENC_RATE = 速度1时每周期编码值增量，巡航时自动实测
#                （go_straight / xunxian_distance 稳定巡航时）；想手动填就把 PID_ENC_AUTO 改 0
# 白线巡不了 :  先确认程序里真的有 set_line_color(0)；
#                还不行再看 PID_TRACE_LEVEL（-1 自动 / 0 / 1 强制，只管循迹卡）
# 后退       :  只有「走距离」支持负速度；巡线类积木只认正数
#                （倒退巡线时左右修正方向是反的，会越走越偏）
# 量距离     :  wheel_dist()  = 两轮编码绝对值的平均，三个「走距离」类积木都用它
#                （只读左轮会因打滑 / 曲线偏差而失准，单轮卡住还会死循环）
#
# ---------------- 没有挂积木的内部函数（手写 Python 时才用得上） ----------------
#  下面这些函数现在没有任何积木会生成调用，静态检查会报「定义了没被调用」。
#  它们是留给「在程序里直接手写一行 Python」用的，不是漏掉的积木：
#    go_stalled()          上一次「走距离」是不是被停滞保护提前结束的
#                          正常走完 False / 电机堵转·轮子被卡·编码器没插 True
#    clear_pid_override()  撤掉「设置PID Kp Ki Kd」的覆盖值，回到六组默认表
#    learn_cz(0 / 1)       手动示教 4 光电：0 = 底色光值，1 = 压线光值
#                          （正常做法是用「数据测试」的场地学习，不用手写这个）
#    xunxian_shoot(v, n)   冲过路口。积木已取消，功能由「路口类型 = +冲出」覆盖
#    cz_sat(i)             旧版 4 光电饱和判定，已被 cz_lost / cz_near_bg 取代
#    param_idx()           旧版参数组下标，apply_param() 里已经内联算过一遍
#  真要用 cz_sat / param_idx 的话先确认它们的口径还和现在的 apply_param() 一致，
#  否则会拿到和实际生效值不一样的组号。
# 路口停     :  xunxian_stop_junction(速度, 路口类型, 调整编码值, 是否对齐)
#                路口类型 1左 2右 3T / 4左+冲出 5右+冲出 6T+冲出
#                停稳之后顺序固定：先对齐（可选）再走调整编码值
#                是否对齐 0不需要 1左 2右 3两侧；+冲出 时车已离开横线，该参数被忽略
#                提示音：PID_JUNC_BEEP = 1（默认）确认路口那一刻立刻短鸣一声，
#                        带 +冲出 时是「先响再冲」，不是冲完才响；
#                        改成 0 退回老行为（停稳时响 速度×PID_STOP_SETTLE 秒）
#                短鸣时长 PID_JUNC_BEEP_T，默认 0.06 秒
#                ★ 连着两块选同一种路口：第二块会先把车开出当前路口，再找下一个。
#                  不加这一步的话，第一块停在右路口后车还压着横线，第二块一进循环
#                  就又判成路口、原地再停一次 —— 同一个路口被消耗两次。
#                  （带「+冲出」没这个问题：它冲过去了。）
#                  开关 PID_JUNC_LEAVE（默认 1），保险丝 PID_JUNC_LEAVE_MAX 秒。
# 转到线     :  turn_left_line() / turn_right_line()
#                两段判定：先到那一路压线 -> 后到那一路压线 -> 停
#                4 光电通道：左转 P1->P2，右转 P4->P3；循迹卡：左转 ch1->ch4，右转 ch7->ch4
#                转正段（只对 4 光电）：PID_TURN_SETTLE = 1（默认）两段之后换慢速继续同向转，
#                        直到「后到那一路离开」或「再往前一路压上」，线落到 P2/P3 边界=正中
#                        （两个条件取先到：线窄时同时成立，线宽时后一个先成立，不会转过头）
#                        = 0 关闭，停在 P2/P3（略偏一点）
#                转正段转速 PID_TURN_SETTLE_SP(20)，保险丝 PID_TURN_SETTLE_MAX(200)
#                转弯速度固定 var_zhuan_wan_su_du(40)，要改就改这个变量
# 转角度     :  turn_angle(90, 0)   正数右转、负数左转，范围 -180 ~ +180
#                模式 0 双轮转（绕车身中心）/ 1 左单轮转（绕右轮）/ 2 右单轮转（绕左轮）
#                开环：只数编码值，没有陀螺仪。角度 = 两轮弧长差 / 轮距，
#                所以要填对轮径（E017 优先，没填再看 E004 轮胎类型）和轮距（E008，没填默认 12.0）：
#                   双轮 编码值 = θ·B·CPR/(360·D)     单轮 编码值 = θ·B·CPR/(180·D)
#                CPR 按 E005 自动选（白红/小型 360，灰红 2048；官方文档已核对）
#                轮径：E004 = 1 小轮胎 JMC-JM-0209「6525」Φ65 / 2 大轮胎 JMC-JM-0242「7020」Φ70
#                    （型号前两位就是直径 mm；不填按小轮胎算）
#                轮距：装配尺寸，官方没有 —— 量一下，或者拿官方 move 库当尺子：
#                    跑 move.SetMoveRunAngle("turnright", 40, 90) 记下 M1 编码值 C_ref，
#                    再跑 turn_angle(90, 0) 记下 C_ours，
#                    PID_TURN_TRIM = 原值 × C_ref / C_ours   （README「转角度」章有步骤）
#                转速 PID_TURN_SP(40)，短转（<300 编码值）按目标自动降速
#                想看实际转了多少度：用「数据测试」的「显示角度」积木
# 车身对齐   :  align_line(3)   1=只对左边 2=只对右边 3=两侧都压线
#                在路口横线上把车身摆正用 3；两侧都不在线上会直接放弃并双短声
#                转速固定 PID_ALIGN_SP(25)、最大转角 PID_ALIGN_MAX，传 0 就用常量
# 脱线找线   :  find_line(1, 30, 0)   —— 已取消积木
#                1=向左找 2=向右找，返回 True=找到了；最多转 PID_FIND_MAX 个编码值。
#                现在只有 xunxian_shoot() 内部调用它，普通巡线靠核心自带的满舵保护。
# 冲过路口   :  xunxian_shoot(速度, 编码值)   —— 已取消积木，功能由「路口类型 = +冲出」覆盖
#                留着函数只为临时调试：它边巡边冲、中途脱线会原地短扫找回，
#                和「+冲出」的纯直行冲出略有不同。
#                上面这两块都已无积木入口，想彻底瘦身可以整段删掉，别处不引用。
# 增益速度自适应 : PID_GAIN_SP，填 0 关闭；填 50 = 速度 50 系数 1、速度 100 系数 2
# 大偏差降速 :  PID_SLOW_ERR(60) 误差超过它开始降速，PID_SLOW_MIN(0.4) 满量程保留比例
#                弯道前馈 PID_SLOW_LEAD(1.0)：误差还在变大时按变化率放大等效误差，
#                进弯提前减速、出弯提前恢复；填 0 退回只看当前误差
# 路口缓冲期 :  PID_JUNC_QUIET，填 0 关闭；填 3~8 = 过路口后几拍不累积分、不算 D
# 脱线饱和兜底 :  PID_CZ_SAT_LO / HI，官方口径「贴量程两端 = 这路没看到线」
#                循迹卡 0~255 用默认 2 / 254；4 光电若白底会读到量程边界就把 HI 调大
`;

        return {
            Python: {
                // 初始化：引入模块 + 设定巡线颜色 + 注入整段底层
                block_init: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let line_color = block.getFieldValue("line_color");

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    // 不直接给变量赋值：万一积木体落在函数体内，那就是局部变量，
                    // 底层所有函数读到的仍是全局默认值 1 —— 白线就会按黑线跑。
                    // 改成调用 set_line_color()，由它去改 PID_CFG 里的元素，
                    // 不管生成在模块级还是函数内都一定生效。
                    // volt_update()：开机先读一次电池电压，让电压补偿立刻有基准
                    // （每个动作开头还会再读一次，这里只是让第一段巡线也带上补偿）。
                    // cz_load()：从控制器读回场地学习存下的示教值，重跑不用再教。
                    // 顺序不能换：cz_load 要按巡线颜色判断「压线是低值还是高值」，
                    // 所以必须排在 set_line_color 之后。
                    // geo_save()：把轮距写进 E008（E016 同值镜像兼容旧版）、轮径写进 E017，
                    // 给「数据测试」的「显示角度」用同一套几何参数。
                    return `set_line_color(${line_color})\r\ncz_load()\r\nvolt_update()\r\ngeo_save()\r\n`;
                },

                // 设置PID参数：用过这个积木 -> 用积木里填的 Kp / Ki / Kd
                //               没用过     -> 底层六组默认表按 E005 × E007 自动选
                block_pidset: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let kp = ScratchBlocks.Python.valueToCode(block, "kp", 16);
                    let ki = ScratchBlocks.Python.valueToCode(block, "ki", 16);
                    let kd = ScratchBlocks.Python.valueToCode(block, "kd", 16);

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    return `set_pid_override(${kp}, ${ki}, ${kd})\r\n`;
                },

                // 巡线遇路口停
                block_junction: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let speed = ScratchBlocks.Python.valueToCode(block, "speed", 16);
                    let jtype = block.getFieldValue("jtype");
                    let adjust = ScratchBlocks.Python.valueToCode(block, "adjust", 16);
                    let align = block.getFieldValue("align");

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    return `xunxian_stop_junction(${speed}, ${jtype}, ${adjust}, ${align})\r\n`;
                },

                // 巡线距离
                block_xdistance: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let speed = ScratchBlocks.Python.valueToCode(block, "speed", 16);
                    let bmp = ScratchBlocks.Python.valueToCode(block, "bmp", 16);

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    return `xunxian_distance(${speed}, ${bmp})\r\n`;
                },

                // 左 / 右 转到线
                block_turnline: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let dir = block.getFieldValue("dir");

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    // 转弯速度固定 40，在底层里已经设好（var_zhuan_wan_su_du），这里不用再传
                    if (dir === "1") {
                        return `turn_left_line()\r\n`;
                    }
                    return `turn_right_line()\r\n`;
                },

                // 走距离
                block_gostraight: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let sp = ScratchBlocks.Python.valueToCode(block, "sp", 16);
                    let bmp = ScratchBlocks.Python.valueToCode(block, "bmp", 16);

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    return `go_straight(${sp}, ${bmp})\r\n`;
                },

                // 转编码值
                block_turnbmz: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let spl = ScratchBlocks.Python.valueToCode(block, "spl", 16);
                    let spr = ScratchBlocks.Python.valueToCode(block, "spr", 16);
                    let bmp = ScratchBlocks.Python.valueToCode(block, "bmp", 16);

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    return `turn_bmz(${spl}, ${spr}, ${bmp})\r\n`;
                },

                // 转角度：按编码值算出「转这么多度驱动轮要走多少编码值」，
                //   正数 = 右转（顺时针），三种模式决定绕哪个点转
                block_turnangle: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let angle = ScratchBlocks.Python.valueToCode(block, "angle", 16);
                    let mode = block.getFieldValue("turn_mode");

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    return `turn_angle(${angle}, ${mode})\r\n`;
                },

                // 车身对齐：原地慢转，把车身摆正到线上（在路口横线上用「两侧都压线」）
                //   哪一侧没压线就往哪一侧转；转满上限还没对上就双短声返回
                //   转速固定用 PID_ALIGN_SP（25），最大转角用 PID_ALIGN_MAX
                //   两个参数都传 0 -> 底层取默认常量，改转速/上限只改常量，不用动程序
                block_align: function (block) {
                    (ScratchBlocks.Python.Import("rcu"),
                        ScratchBlocks.Python.Import("math"),
                        ScratchBlocks.Python.Import("time"),
                        ScratchBlocks.Python.Import("motor"),
                        ScratchBlocks.Python.Import("sensor"),
                        ScratchBlocks.Python.Import("trace"));

                    let mode = block.getFieldValue("align_mode");

                    ScratchBlocks.Python.functionNames_["PID巡线_底层"] = CORE;

                    return `align_line(${mode})\r\n`;
                },
            },
        };
    }

    getInfo() {
        return {
            id: "PIDXunXian0001E6E7M6",
            name: "PID巡线",
            color1: "#c0392b",
            color2: "#96281b",
            color3: "#96281b",
            blockIconURI:
                (this.imgs && this.imgs.blockIcon && this.imgs.blockIcon["PID"]) ||
                "",
            menuIconURI:
                (this.imgs && this.imgs.menuIcon && this.imgs.menuIcon["PID"]) ||
                "",
            supportDevice: ["E6", "E7", "M6"],
            blocks: [
                {
                    opcode: "block_init",
                    blockType: "command",
                    text: "初始化 巡线颜色 [line_color]",
                    arguments: {
                        line_color: {
                            type: "string",
                            menu: "menu_line_color",
                            defaultValue: "1",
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
                            defaultValue: "0.8",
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
                    text: "转角度 [angle] 度 模式 [turn_mode]",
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
                text: "T路口",
                value: "3",
            },
            {
                text: "左路口+冲出",
                value: "4",
            },
            {
                text: "右路口+冲出",
                value: "5",
            },
            {
                text: "T路口+冲出",
                value: "6",
            },
        ];
    }

    // 停稳之后要不要摆正车身（和「车身对齐」积木同一套逻辑）
    //   +冲出 时车已离开横线，对齐参数会被忽略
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
        PIDXunXian0001E6E7M6: PIDXunXian0001E6E7M6Block,
    };
})();
