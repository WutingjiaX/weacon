import Foundation

public enum TerminalLifecyclePolicy {
    /// 相同 Chat 的当前活会话必须先于旧关闭回执；同状态优先最新实例。
    public static func precedes(active: Bool, order: UInt64, otherActive: Bool, otherOrder: UInt64) -> Bool {
        if active != otherActive { return active }
        return order > otherOrder
    }
}
