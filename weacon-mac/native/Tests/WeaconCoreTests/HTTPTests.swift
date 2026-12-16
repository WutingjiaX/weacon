import XCTest
@testable import WeaconCore

final class HTTPTests: XCTestCase {
    private final class Fixture {
        let process = Process()
        let output = Pipe()
        let base: URL
        init() throws {
            // 仅隔离 loopback fixture；不使用真实账号、Cookie 或平台服务。
            process.executableURL = URL(fileURLWithPath: "/usr/bin/python3")
            process.arguments = ["-I", "-u", "-c", """
            import http.server, signal
            # Swift 工作线程可能将被屏蔽的 SIGTERM 继承给 fixture。
            signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGTERM})
            class Handler(http.server.BaseHTTPRequestHandler):
                def log_message(self, *args): pass
                def do_GET(self):
                    if self.path == '/redirect':
                        self.send_response(302)
                        self.send_header('Location', '/secret')
                        self.end_headers()
                    elif self.path == '/large':
                        self.send_response(200)
                        self.end_headers()
                        try: self.wfile.write(b'x' * 1100000)
                        except (BrokenPipeError, ConnectionResetError): pass
                    elif self.path == '/set':
                        self.send_response(200)
                        self.send_header('Set-Cookie', 'fake_session=fixture; Path=/')
                        self.end_headers()
                        self.wfile.write(b'{}')
                    elif self.path == '/cookie':
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(self.headers.get('Cookie', '').encode())
                    elif self.path == '/broker-cli':
                        self.send_response(400)
                        self.end_headers()
                        self.wfile.write('{"ok":false,"error":"本机未找到 codex，请检查安装及 weacon-agent 的 PATH"}'.encode())
                    elif self.path == '/broker-hook':
                        self.send_response(400)
                        self.end_headers()
                        self.wfile.write('{"ok":false,"error":"请安装或更新 Weacon Plugin，并在原生 CLI 信任 Weacon Hook"}'.encode())
                    elif self.path == '/broker-binding':
                        self.send_response(400)
                        self.end_headers()
                        self.wfile.write(b'{"ok":false,"error":"Device binding changed; rerun weacon-agent plugin install"}')
                    elif self.path == '/login':
                        self.send_response(401)
                        self.end_headers()
                        self.wfile.write(b'{}')
                    else:
                        self.send_response(200)
                        self.end_headers()
                        self.wfile.write(b'{}')
            server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
            print(server.server_address[1], flush=True)
            server.serve_forever()
            """]
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            try process.run()
            var line = Data()
            while true {
                guard let byte = try output.fileHandleForReading.read(upToCount: 1), !byte.isEmpty else {
                    process.terminate(); throw WeaconError.invalid("测试 fixture 未启动")
                }
                if byte == Data([10]) { break }
                line.append(byte)
            }
            guard let port = String(data: line, encoding: .utf8).flatMap(Int.init) else { throw WeaconError.invalid("测试端口无效") }
            base = URL(string: "http://127.0.0.1:\(port)")!
        }
        func close() {
            process.terminate()
            process.waitUntilExit()
            try? output.fileHandleForReading.close()
        }
        func url(_ path: String) -> URL { base.appendingPathComponent(path) }
    }
    func testRedirectRejectedAndCookieJarDisabled() async throws {
        let fixture = try Fixture(); defer { fixture.close() }
        let client = HTTPClient()
        do { _ = try await client.request(fixture.url("redirect"), cookie: "fake_session=private"); XCTFail("必须拒绝重定向") }
        catch {}
        _ = try await client.request(fixture.url("set"))
        let (empty, _) = try await client.request(fixture.url("cookie"))
        XCTAssertEqual(empty, Data())
        let (explicit, _) = try await client.request(fixture.url("cookie"), cookie: "fake_session=explicit")
        XCTAssertEqual(String(data: explicit, encoding: .utf8), "fake_session=explicit")
    }
    func testBroker401AndActionablePrepareErrors() async throws {
        let fixture = try Fixture(); defer { fixture.close() }
        let client = HTTPClient()
        struct Reply: Decodable { let ok: Bool? }
        for (path, expected) in [("login", BrokerIssue.localAuthorization), ("broker-cli", .missingCLI),
                                 ("broker-hook", .hookTrust), ("broker-binding", .pluginBindingChanged)] {
            do {
                _ = try await client.json(Reply.self, url: fixture.url(path), bearer: "fixture", authority: .broker)
                XCTFail("broker 错误不得成功")
            } catch { XCTAssertEqual(error as? WeaconError, .broker(expected)) }
        }
        XCTAssertEqual(BrokerIssue.response(status: 400, data: Data("{\"error\":\"Node.js 22.15 或更新版本\"}".utf8)), .upgradeCLI)
        let secret = "secret-do-not-display"
        let issue = BrokerIssue.response(status: 400, data: Data("{\"error\":\"unknown \(secret)\"}".utf8))
        XCTAssertEqual(issue, .rejected)
        XCTAssertFalse(issue.message.contains(secret))
    }
    func testBindingRepairTrustAndSessionOccupancyHaveDistinctDiagnostics() throws {
        let samples: [(String, BrokerIssue)] = [
            ("Device binding changed; rerun weacon-agent plugin install", .pluginBindingChanged),
            ("Official Skill resources changed or are missing; rerun plugin install", .pluginInstall),
            ("Open codex, use /hooks and review/trust the Weacon entries; then run plugin doctor", .hookTrust),
            ("原生会话已在 Codex 服务中打开，请返回原终端", .sessionInUse)
        ]
        for (description, expected) in samples {
            let data = try JSONSerialization.data(withJSONObject: ["error": description + " private-diagnostic"])
            let issue = BrokerIssue.response(status: 400, data: data)
            XCTAssertEqual(issue, expected)
            XCTAssertFalse(issue.message.contains("private-diagnostic"))
        }
    }
    func testResponseBudgetAndLoginState() async throws {
        let fixture = try Fixture(); defer { fixture.close() }
        let client = HTTPClient()
        do { _ = try await client.request(fixture.url("large")); XCTFail("必须限制响应大小") } catch {}
        struct Reply: Decodable { let ok: Bool? }
        do { _ = try await client.json(Reply.self, url: fixture.url("login")); XCTFail("401 必须转登录态") }
        catch { XCTAssertEqual(error as? WeaconError, .login) }
    }
}
