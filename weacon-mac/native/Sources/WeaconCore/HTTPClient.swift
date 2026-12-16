import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// 每次请求独立、无 Cookie jar、无代理、无重定向；所有秘密只在原生内存中。
public final class HTTPClient {
    public init() {}
    public func request(_ url: URL, method: String = "GET", body: [String: Any]? = nil,
                        cookie: String? = nil, bearer: String? = nil, timeout: TimeInterval = 12) async throws -> (Data, HTTPURLResponse) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: timeout)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let cookie { request.setValue(cookie, forHTTPHeaderField: "Cookie") }
        if let bearer { request.setValue("Bearer " + bearer, forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let transfer = BoundedTransfer()
        return try await transfer.run(request)
    }
    public func json<T: Decodable>(_ type: T.Type, url: URL, method: String = "GET", body: [String: Any]? = nil,
                                   cookie: String? = nil, bearer: String? = nil, timeout: TimeInterval = 12,
                                   authority: RequestAuthority = .platform) async throws -> T {
        let (data, response) = try await request(url, method: method, body: body, cookie: cookie, bearer: bearer, timeout: timeout)
        if authority == .broker {
            let envelope = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            if response.statusCode != 200 || envelope?["ok"] as? Bool != true {
                throw WeaconError.broker(BrokerIssue.response(status: response.statusCode, data: data))
            }
        } else {
            if response.statusCode == 401 { throw WeaconError.login }
            guard response.statusCode == 200 else { throw WeaconError.invalid("接口请求失败（HTTP \(response.statusCode)）") }
        }
        return try JSONDecoder().decode(type, from: data)
    }
}

private final class BoundedTransfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var task: URLSessionDataTask?
    private var cancelled = false
    private var continuation: CheckedContinuation<(Data, HTTPURLResponse), Error>?
    private var session: URLSession?
    private var data = Data()
    private var response: HTTPURLResponse?
    private var failure: Error?
    func run(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        try await withTaskCancellationHandler(operation: {
            try await withCheckedThrowingContinuation { continuation in
                let configuration = URLSessionConfiguration.ephemeral
                configuration.httpCookieStorage = nil
                configuration.httpShouldSetCookies = false
                configuration.urlCredentialStorage = nil
                configuration.urlCache = nil
                configuration.connectionProxyDictionary = [:]
                let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
                lock.lock()
                self.continuation = continuation
                self.session = session
                let task = session.dataTask(with: request)
                self.task = task
                let cancelled = self.cancelled
                lock.unlock()
                task.resume()
                if cancelled { task.cancel() }
            }
        }, onCancel: {
            self.lock.lock(); self.cancelled = true; let task = self.task; self.lock.unlock()
            task?.cancel()
        })
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        failure = WeaconError.invalid("接口拒绝重定向，请检查平台环境")
        completionHandler(nil)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        guard let http = response as? HTTPURLResponse, response.expectedContentLength <= 1024 * 1024 else {
            failure = WeaconError.invalid("接口响应过大或不是 HTTP")
            completionHandler(.cancel); return
        }
        self.response = http
        completionHandler(.allow)
    }
    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        if self.data.count + data.count > 1024 * 1024 {
            failure = WeaconError.invalid("接口响应超过大小限制")
            dataTask.cancel()
        } else { self.data.append(data) }
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        lock.lock(); let continuation = self.continuation; self.continuation = nil; lock.unlock()
        if let failure = failure ?? error { continuation?.resume(throwing: failure) }
        else if let response { continuation?.resume(returning: (data, response)) }
        else { continuation?.resume(throwing: WeaconError.invalid("接口未返回响应")) }
        session.finishTasksAndInvalidate()
        self.session = nil
    }
}
