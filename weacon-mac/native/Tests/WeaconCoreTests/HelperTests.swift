import XCTest
@testable import WeaconCore

final class HelperTests: XCTestCase {
    private func run(_ program: String, process: HelperProcess = HelperProcess(), input: String = "{}\n", timeout: TimeInterval = 2) async throws -> Data {
        // 仅测试固定 fixture shell；产品永不调用 shell，网页也不能提供 program。
        try await process.run(executable: URL(fileURLWithPath: "/bin/sh"), arguments: ["-c", program],
                              environment: ["PATH": "/usr/bin:/bin"], directory: FileManager.default.temporaryDirectory,
                              input: Data(input.utf8), timeout: timeout)
    }
    func testInputEOFAndOutputReply() async throws {
        let data = try await run("while read line; do :; done; printf '{\"state\":\"unbound\"}\\n'")
        XCTAssertEqual(try HelperProcess.decodeReply(data).checked().state, .unbound)
    }
    func testDrainLargeStderrAndNoFinalNewline() async throws {
        let data = try await run("read line; i=0; while [ $i -lt 1500 ]; do printf 'diagnostic diagnostic diagnostic diagnostic\\n' >&2; i=$((i+1)); done; printf '{\"state\":\"login\"}'")
        XCTAssertEqual(try HelperProcess.decodeReply(data).checked().state, .login)
    }
    func testMultipleLinesAndMalformedReplyRejected() throws {
        for bad in ["{\"state\":\"unbound\"}\n\n", "{\"state\":\"unbound\"}\n{\"state\":\"login\"}", "not-json", "", "{\"state\":\"ready\"}"] {
            XCTAssertThrowsError(try HelperProcess.decodeReply(Data(bad.utf8)))
        }
    }
    func testNonzeroExitAndOverflow() async throws {
        do { _ = try await run("read line; printf '{\"state\":\"unbound\"}'; exit 7"); XCTFail("应拒绝非零退出") } catch {}
        do { _ = try await run("read line; i=0; while [ $i -lt 3000 ]; do printf '0123456789012345678901234567890123456789'; i=$((i+1)); done"); XCTFail("应拒绝超大 stdout") } catch {}
    }
    func testTimeoutWithUnreadStdin() async throws {
        let start = Date()
        do { _ = try await run("exec sleep 10", input: String(repeating: "a", count: 30000), timeout: 0.1); XCTFail("应限时退出") } catch {}
        XCTAssertLessThan(Date().timeIntervalSince(start), 2)
    }
    func testCancelThenRetryAndLateExitIsolation() async throws {
        let process = HelperProcess()
        let operation = Task { try await run("exec sleep 10", process: process) }
        try await Task.sleep(nanoseconds: 50_000_000)
        operation.cancel()
        do { _ = try await operation.value; XCTFail("取消不得成功") } catch {}
        let data = try await run("read line; printf '{\"state\":\"unbound\"}\\n'", process: process)
        XCTAssertEqual(try HelperProcess.decodeReply(data).checked().state, .unbound)
    }
    func testFastExitAlwaysDrainsSingleReader() async throws {
        let process = HelperProcess()
        for _ in 0..<50 {
            let data = try await run("read line; printf '{\"state\":\"unbound\"}\\n'", process: process)
            XCTAssertEqual(try HelperProcess.decodeReply(data).checked().state, .unbound)
        }
    }
    func testEOFDoesNotCompleteBeforeExit() async throws {
        let process = HelperProcess()
        let started = Date()
        let data = try await process.run(executable: URL(fileURLWithPath: "/usr/bin/python3"),
            arguments: ["-I", "-c", "import os,time; os.read(0,1024); os.write(1,b'{\"state\":\"unbound\"}'); os.close(1); time.sleep(0.15)"],
            environment: ["PATH": "/usr/bin:/bin"], directory: FileManager.default.temporaryDirectory,
            input: Data("{}\\n".utf8), timeout: 2)
        XCTAssertGreaterThanOrEqual(Date().timeIntervalSince(started), 0.14)
        XCTAssertEqual(try HelperProcess.decodeReply(data).checked().state, .unbound)
    }
    func testOldCancellationAndDelayedKillCannotAffectNewJob() async throws {
        let process = HelperProcess()
        let old = Task { try await run("exec sleep 10", process: process) }
        try await Task.sleep(nanoseconds: 50_000_000)
        old.cancel()
        _ = try? await old.value
        // 旧 run 的取消处理与延迟 SIGKILL 到达时，新助手仍在运行。
        let data = try await run("read line; sleep 1.2; printf '{\"state\":\"unbound\"}\\n'", process: process, timeout: 3)
        XCTAssertEqual(try HelperProcess.decodeReply(data).checked().state, .unbound)
    }
    func testConcurrentConnectRefused() async throws {
        let process = HelperProcess()
        let operation = Task { try await run("exec sleep 10", process: process) }
        try await Task.sleep(nanoseconds: 50_000_000)
        do { _ = try await run("printf '{}'", process: process); XCTFail("并发助手不得启动") } catch {}
        operation.cancel()
        _ = try? await operation.value
    }
}
