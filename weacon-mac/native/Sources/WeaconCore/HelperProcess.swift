import Foundation
#if os(macOS)
import Darwin
#else
import Glibc
#endif

/// 有界的短时助手 I/O。stdout EOF 与进程退出都到达才完成；不在主线程等待 pipe。
public final class HelperProcess: @unchecked Sendable {
    private let queue = DispatchQueue(label: "weacon.helper.io")
    private let lock = NSLock()
    private var active: Job?
    private final class Job: @unchecked Sendable {
        let process = Process()
        let input = Pipe(), output = Pipe()
        var data = Data()
        var exited = false
        var eof = false
        var cancelled = false
        var continuation: CheckedContinuation<Data, Error>?
        var timeout: DispatchWorkItem?
    }
    public init() {}
    public func cancel() {
        // 调用时固定要取消的实例，排队期间的新任务不能成为取消目标。
        lock.lock(); let job = active; lock.unlock()
        queue.async { [self] in
            if let job { finish(job, result: .failure(WeaconError.stale)) }
        }
    }
    public func run(executable: URL, arguments: [String], environment: [String: String], directory: URL,
                    input: Data, timeout: TimeInterval = 250) async throws -> Data {
        let job = Job()
        return try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            return try await withCheckedThrowingContinuation { continuation in
                queue.async { [self] in
                    if job.cancelled { continuation.resume(throwing: WeaconError.stale); return }
                    lock.lock()
                    guard active == nil else { lock.unlock(); continuation.resume(throwing: WeaconError.invalid("建联操作正在进行")); return }
                    active = job; lock.unlock()
                    job.continuation = continuation
                    job.process.executableURL = executable
                    job.process.arguments = arguments
                    job.process.currentDirectoryURL = directory
                    job.process.environment = environment
                    job.process.standardInput = job.input
                    job.process.standardOutput = job.output
                    // 直接丢弃诊断，不增加第二个 pipe，也不暴露凭据。
                    job.process.standardError = FileHandle.nullDevice
                    job.process.terminationHandler = { [weak self, weak job] _ in
                        self?.queue.async { [weak self, weak job] in
                            guard let self, let job, self.isActive(job) else { return }
                            job.exited = true
                            self.completeIfReady(job)
                        }
                    }
                    do {
                        guard input.count <= 32768 else { throw WeaconError.invalid("建联助手输入过大") }
                        try job.process.run()
                        readReply(job)
                        // 不同系统的 pipe 容量不同；即使助手不读 stdin，限时/取消队列也不会被写端阻塞。
                        DispatchQueue.global(qos: .utility).async { [weak self, weak job] in
                            guard let job else { return }
                            do {
                                try job.input.fileHandleForWriting.write(contentsOf: input)
                                try job.input.fileHandleForWriting.close()
                            } catch {
                                self?.queue.async { [weak self, weak job] in
                                    guard let self, let job, self.isActive(job) else { return }
                                    self.finish(job, result: .failure(WeaconError.invalid("无法写入建联助手输入")))
                                }
                            }
                        }
                    } catch {
                        finish(job, result: .failure(WeaconError.invalid("无法启动包内建联助手"))); return
                    }
                    let timer = DispatchWorkItem { [weak self, weak job] in
                        guard let self, let job, self.isActive(job) else { return }
                        self.finish(job, result: .failure(WeaconError.invalid("连接超时，请重新检查本机连接。")))
                    }
                    job.timeout = timer
                    queue.asyncAfter(deadline: .now() + timeout, execute: timer)
                }
            }
        }, onCancel: {
            // 只取消此 run 的 job，旧 Task 的取消不能结束后来的助手。
            self.queue.async { [self] in
                job.cancelled = true
                if isActive(job) { finish(job, result: .failure(WeaconError.stale)) }
            }
        })
    }
    // 短时进程可能在第二次可读通知前退出；在状态队列外读取有界流直到 EOF。
    private func readReply(_ job: Job) {
        DispatchQueue.global(qos: .utility).async { [self] in
            let stream = job.output.fileHandleForReading
            defer { try? stream.close() }
            do {
                var output = Data()
                while let chunk = try stream.read(upToCount: 4096), !chunk.isEmpty {
                    guard output.count + chunk.count <= 65536 else {
                        throw WeaconError.invalid("建联助手响应超过大小限制")
                    }
                    output.append(chunk)
                }
                let reply = output
                queue.async { [self] in
                    guard isActive(job) else { return }
                    job.data = reply
                    job.eof = true
                    completeIfReady(job)
                }
            } catch {
                queue.async { [self] in
                    finish(job, result: .failure(WeaconError.invalid("无法读取建联助手响应")))
                }
            }
        }
    }
    private func isActive(_ job: Job) -> Bool { lock.lock(); defer { lock.unlock() }; return active === job }
    private func completeIfReady(_ job: Job) {
        guard job.exited, job.eof else { return }
        guard job.process.terminationReason == .exit, job.process.terminationStatus == 0 else {
            finish(job, result: .failure(WeaconError.invalid("建联助手执行失败"))); return
        }
        finish(job, result: .success(job.data))
    }
    private func finish(_ job: Job, result: Result<Data, Error>) {
        lock.lock()
        guard active === job else { lock.unlock(); return }
        active = nil; lock.unlock()
        job.timeout?.cancel()
        job.process.terminationHandler = nil
        if job.process.isRunning {
            job.process.terminate()
            queue.asyncAfter(deadline: .now() + 1) {
                // Process 的 exit 状态防止 PID 回收后误杀另一进程。
                if job.process.isRunning { kill(job.process.processIdentifier, SIGKILL) }
            }
        }
        try? job.input.fileHandleForWriting.close()
        let continuation = job.continuation; job.continuation = nil
        continuation?.resume(with: result)
    }
    public static func decodeReply(_ data: Data) throws -> LinkReply {
        guard data.count <= 65536, var text = String(data: data, encoding: .utf8), !text.isEmpty else {
            throw WeaconError.invalid("建联助手未返回有效文本")
        }
        if text.hasSuffix("\n") { text.removeLast() }
        if text.hasSuffix("\r") { text.removeLast() }
        guard !text.contains("\n"), !text.contains("\r"), !text.isEmpty else {
            throw WeaconError.invalid("建联助手必须返回单行 JSON")
        }
        let reply = try JSONDecoder().decode(LinkReply.self, from: Data(text.utf8))
        _ = try reply.checked()
        return reply
    }
}
