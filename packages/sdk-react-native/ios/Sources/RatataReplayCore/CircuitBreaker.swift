import Foundation

/// 5-consecutive-error session circuit breaker protecting the host app from crash loops or persistent replay faults.
public final class CircuitBreaker {
    public let maxConsecutiveErrors: Int
    public private(set) var consecutiveErrors: Int = 0
    public private(set) var isTripped: Bool = false

    private let lock = NSLock()

    public init(maxConsecutiveErrors: Int = 5) {
        self.maxConsecutiveErrors = max(1, maxConsecutiveErrors)
    }

    /// Records a failure and returns `true` if the circuit breaker is now tripped.
    @discardableResult
    public func recordFailure() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        consecutiveErrors += 1
        if consecutiveErrors >= maxConsecutiveErrors {
            isTripped = true
        }
        return isTripped
    }

    /// Records a successful operation, resetting `consecutiveErrors` to 0 when not already tripped.
    public func recordSuccess() {
        lock.lock()
        defer { lock.unlock() }
        if !isTripped {
            consecutiveErrors = 0
        }
    }

    /// Re-arms the circuit breaker when starting a brand-new session.
    public func resetForNewSession() {
        lock.lock()
        defer { lock.unlock() }
        consecutiveErrors = 0
        isTripped = false
    }

    public func snapshot() -> (tripped: Bool, consecutiveErrors: Int) {
        lock.lock()
        defer { lock.unlock() }
        return (isTripped, consecutiveErrors)
    }
}
