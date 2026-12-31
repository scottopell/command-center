import AppKit
import WebKit

/// Draggable vertical divider separating the function area from the side-panel browser.
final class BrowserDividerView: NSView {
    var onDragDelta: ((CGFloat) -> Void)?
    private var lastX: CGFloat = 0

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.14, alpha: 1).cgColor
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func resetCursorRects() {
        addCursorRect(bounds, cursor: .resizeLeftRight)
    }

    override func mouseDown(with event: NSEvent) {
        lastX = event.locationInWindow.x
    }

    override func mouseDragged(with event: NSEvent) {
        let currentX = event.locationInWindow.x
        let delta = lastX - currentX
        lastX = currentX
        if delta != 0 {
            onDragDelta?(delta)
        }
    }
}

/// Isolated native side-panel browser backed by a disposable non-persistent WKWebsiteDataStore.
/// Never attaches CommandCenter's native script bridge or bundled scheme handler.
final class BrowserPanel: NSView, WKNavigationDelegate, WKUIDelegate {
    static let profileDefaultsKey = "CommandCenter.BrowserChromeProfile"

    let cookieReader: ChromeCookieReader
    let externalOpener: (URL) -> Bool
    let defaults: UserDefaults
    var chromeOpener: (URL) -> Bool
    var localSourceOrigins: () -> [String]
    var onToggleExpand: (() -> Void)?
    var onClose: (() -> Void)?

    let header = NSView()
    let backButton = NSButton(title: "‹", target: nil, action: nil)
    let forwardButton = NSButton(title: "›", target: nil, action: nil)
    let locationLabel = NSTextField(labelWithString: "")
    let profilePopup = NSPopUpButton(frame: .zero, pullsDown: false)
    let reloadLoginButton = NSButton(title: "Reload Login", target: nil, action: nil)
    let openInChromeButton = NSButton(title: "Open in Chrome", target: nil, action: nil)
    let expandButton = NSButton(title: "Expand", target: nil, action: nil)
    let closeButton = NSButton(title: "×", target: nil, action: nil)
    let noticeBar = NSView()
    let noticeLabel = NSTextField(labelWithString: "")
    let webContainer = NSView()
    private var noticeHeightConstraint: NSLayoutConstraint!

    private(set) var webView: WKWebView?
    private(set) var currentURL: URL?
    private(set) var profiles = [ChromeProfile]()
    private(set) var selectedProfile: String = "Default"
    private(set) var isExpanded = false
    private(set) var hydratedHosts = Set<String>()
    private var sessionID = 0
    private var loadGeneration = 0
    private var titleObservation: NSKeyValueObservation?
    private var urlObservation: NSKeyValueObservation?

    private let amber = NSColor(calibratedRed: 0.98, green: 0.72, blue: 0.18, alpha: 1)
    private let commandOrange = NSColor(calibratedRed: 1, green: 0.61, blue: 0.16, alpha: 1)

    init(
        cookieReader: ChromeCookieReader,
        externalOpener: @escaping (URL) -> Bool,
        chromeOpener: ((URL) -> Bool)? = nil,
        localSourceOrigins: @escaping () -> [String] = { [] },
        defaults: UserDefaults = .standard
    ) {
        self.cookieReader = cookieReader
        self.externalOpener = externalOpener
        self.defaults = defaults
        self.chromeOpener = chromeOpener ?? { url in
            #if !RETAINED_NAVIGATION_PROBE
            if let chromeURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
                NSWorkspace.shared.open([url], withApplicationAt: chromeURL, configuration: NSWorkspace.OpenConfiguration())
                return true
            }
            #endif
            return externalOpener(url)
        }
        self.localSourceOrigins = localSourceOrigins
        #if !RETAINED_NAVIGATION_PROBE
        if let saved = defaults.string(forKey: Self.profileDefaultsKey), !saved.isEmpty {
            self.selectedProfile = saved
        }
        #endif
        super.init(frame: .zero)
        buildUI()
        #if RETAINED_NAVIGATION_PROBE
        profilePopup.isEnabled = false
        #else
        refreshProfiles()
        #endif
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    private func buildUI() {
        wantsLayer = true
        layer?.backgroundColor = NSColor(calibratedWhite: 0.04, alpha: 1).cgColor

        header.wantsLayer = true
        header.layer?.backgroundColor = NSColor(calibratedWhite: 0.07, alpha: 1).cgColor

        noticeBar.wantsLayer = true
        noticeBar.layer?.backgroundColor = NSColor(calibratedRed: 0.18, green: 0.11, blue: 0.04, alpha: 1).cgColor
        noticeBar.isHidden = true

        webContainer.wantsLayer = true
        webContainer.layer?.backgroundColor = NSColor(calibratedWhite: 0.05, alpha: 1).cgColor

        let navFont = NSFont.monospacedSystemFont(ofSize: 12, weight: .medium)
        let smallFont = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)

        for (button, action, tip) in [
            (backButton, #selector(goBack), "Back"),
            (forwardButton, #selector(goForward), "Forward"),
            (closeButton, #selector(closeClicked), "Close side panel")
        ] {
            button.target = self
            button.action = action
            button.toolTip = tip
            button.font = navFont
            button.isBordered = true
            button.bezelStyle = .rounded
            button.refusesFirstResponder = true
            button.setContentHuggingPriority(.required, for: .horizontal)
            button.setContentCompressionResistancePriority(.required, for: .horizontal)
        }

        for (button, action, tip) in [
            (reloadLoginButton, #selector(reloadLoginClicked), "Copy fresh cookies from Chrome and reload"),
            (openInChromeButton, #selector(openInChromeClicked), "Open this URL in Google Chrome"),
            (expandButton, #selector(toggleExpandClicked), "Expand browser to full width")
        ] {
            button.target = self
            button.action = action
            button.toolTip = tip
            button.font = smallFont
            button.isBordered = true
            button.bezelStyle = .rounded
            button.refusesFirstResponder = true
            button.setContentHuggingPriority(.required, for: .horizontal)
            button.setContentCompressionResistancePriority(.required, for: .horizontal)
        }

        profilePopup.font = smallFont
        profilePopup.controlSize = .small
        profilePopup.target = self
        profilePopup.action = #selector(profileChanged)
        profilePopup.refusesFirstResponder = true
        profilePopup.toolTip = "Chrome profile used for cookies"
        profilePopup.setContentHuggingPriority(.required, for: .horizontal)
        profilePopup.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)

        locationLabel.font = smallFont
        locationLabel.textColor = amber
        locationLabel.lineBreakMode = .byTruncatingTail
        locationLabel.setContentHuggingPriority(.defaultLow, for: .horizontal)
        locationLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        noticeLabel.font = smallFont
        noticeLabel.textColor = commandOrange
        noticeLabel.lineBreakMode = .byTruncatingTail

        let row = NSStackView(views: [
            backButton, forwardButton, locationLabel,
            profilePopup, reloadLoginButton, openInChromeButton, expandButton, closeButton
        ])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 6
        row.edgeInsets = NSEdgeInsets(top: 4, left: 8, bottom: 4, right: 8)
        row.translatesAutoresizingMaskIntoConstraints = false
        header.addSubview(row)

        noticeLabel.translatesAutoresizingMaskIntoConstraints = false
        noticeBar.addSubview(noticeLabel)

        [header, noticeBar, webContainer].forEach {
            $0.translatesAutoresizingMaskIntoConstraints = false
            addSubview($0)
        }

        noticeHeightConstraint = noticeBar.heightAnchor.constraint(equalToConstant: 0)

        NSLayoutConstraint.activate([
            header.topAnchor.constraint(equalTo: topAnchor),
            header.leadingAnchor.constraint(equalTo: leadingAnchor),
            header.trailingAnchor.constraint(equalTo: trailingAnchor),
            header.heightAnchor.constraint(equalToConstant: 34),

            row.topAnchor.constraint(equalTo: header.topAnchor),
            row.bottomAnchor.constraint(equalTo: header.bottomAnchor),
            row.leadingAnchor.constraint(equalTo: header.leadingAnchor),
            row.trailingAnchor.constraint(equalTo: header.trailingAnchor),

            profilePopup.widthAnchor.constraint(lessThanOrEqualToConstant: 140),

            noticeBar.topAnchor.constraint(equalTo: header.bottomAnchor),
            noticeBar.leadingAnchor.constraint(equalTo: leadingAnchor),
            noticeBar.trailingAnchor.constraint(equalTo: trailingAnchor),
            noticeHeightConstraint,

            noticeLabel.leadingAnchor.constraint(equalTo: noticeBar.leadingAnchor, constant: 10),
            noticeLabel.trailingAnchor.constraint(equalTo: noticeBar.trailingAnchor, constant: -10),
            noticeLabel.centerYAnchor.constraint(equalTo: noticeBar.centerYAnchor),

            webContainer.topAnchor.constraint(equalTo: noticeBar.bottomAnchor),
            webContainer.leadingAnchor.constraint(equalTo: leadingAnchor),
            webContainer.trailingAnchor.constraint(equalTo: trailingAnchor),
            webContainer.bottomAnchor.constraint(equalTo: bottomAnchor)
        ])

        updateNavigationControls()
    }

    func refreshProfiles() {
        profiles = cookieReader.discoverProfiles()
        profilePopup.removeAllItems()
        if profiles.isEmpty {
            profilePopup.addItem(withTitle: "Chrome: Default")
            profilePopup.item(at: 0)?.representedObject = "Default"
            selectedProfile = "Default"
            return
        }
        for profile in profiles {
            profilePopup.addItem(withTitle: profile.displayName)
            profilePopup.lastItem?.representedObject = profile.directory
        }
        if let index = profiles.firstIndex(where: { $0.directory == selectedProfile }) {
            profilePopup.selectItem(at: index)
        } else {
            selectedProfile = profiles[0].directory
            profilePopup.selectItem(at: 0)
        }
    }

    func selectProfile(_ directory: String) {
        selectedProfile = directory
        defaults.set(directory, forKey: Self.profileDefaultsKey)
        if let index = profiles.firstIndex(where: { $0.directory == directory }) {
            profilePopup.selectItem(at: index)
        }
    }

    func setExpanded(_ expanded: Bool) {
        isExpanded = expanded
        expandButton.title = expanded ? "Split" : "Expand"
        expandButton.toolTip = expanded ? "Restore side-by-side view" : "Expand browser to full width"
    }

    private func ensureWebView() -> WKWebView {
        if let existing = webView { return existing }
        // Separate non-persistent store, no commandCenter script handler, no commandcenter:// scheme handler.
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: webContainer.bounds, configuration: configuration)
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = true
        view.translatesAutoresizingMaskIntoConstraints = false
        webContainer.addSubview(view)
        NSLayoutConstraint.activate([
            view.topAnchor.constraint(equalTo: webContainer.topAnchor),
            view.bottomAnchor.constraint(equalTo: webContainer.bottomAnchor),
            view.leadingAnchor.constraint(equalTo: webContainer.leadingAnchor),
            view.trailingAnchor.constraint(equalTo: webContainer.trailingAnchor)
        ])
        titleObservation = view.observe(\.title, options: [.new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.updateLocationDisplay() }
        }
        urlObservation = view.observe(\.url, options: [.new]) { [weak self] webView, _ in
            DispatchQueue.main.async {
                if let url = webView.url, url.scheme != "about" {
                    self?.currentURL = url
                }
                self?.updateLocationDisplay()
                self?.updateNavigationControls()
            }
        }
        webView = view
        return view
    }

    #if RETAINED_NAVIGATION_PROBE
    func loadProbePage() {
        ensureWebView().loadHTMLString("""
        <!doctype html>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">
        <title>Inert browser fixture</title>
        <label>Synthetic input <input></label>
        """, baseURL: nil)
    }
    #else
    func open(url: URL) {
        guard ExternalLinks.allowed(url.absoluteString, localOrigins: localSourceOrigins()) != nil else {
            showNotice("Blocked disallowed URL.")
            return
        }
        let view = ensureWebView()
        currentURL = url
        updateLocationDisplay()
        updateNavigationControls()
        clearNotice()

        loadGeneration += 1
        let generation = loadGeneration
        let session = sessionID
        let profile = selectedProfile
        let host = url.host?.lowercased()

        guard let host, url.scheme?.lowercased() == "https", !hydratedHosts.contains(host) else {
            view.load(URLRequest(url: url))
            return
        }

        hydrateCookies(for: url, host: host, profile: profile, in: view, session: session) { [weak self] in
            guard let self, self.sessionID == session, self.loadGeneration == generation, self.webView === view else { return }
            view.load(URLRequest(url: url))
        }
    }

    private func hydrateCookies(
        for url: URL,
        host: String,
        profile: String,
        in view: WKWebView,
        session: Int,
        completion: @escaping () -> Void
    ) {
        let reader = cookieReader
        DispatchQueue.global(qos: .userInitiated).async {
            let result = reader.loadCookies(for: url, profile: profile)
            DispatchQueue.main.async { [weak self] in
                guard let self, self.sessionID == session, self.webView === view else {
                    completion()
                    return
                }
                if let message = result.statusMessage {
                    self.showNotice(message)
                }
                guard !result.cookies.isEmpty else {
                    self.hydratedHosts.insert(host)
                    completion()
                    return
                }
                let store = view.configuration.websiteDataStore.httpCookieStore
                let group = DispatchGroup()
                for cookie in result.cookies {
                    group.enter()
                    store.setCookie(cookie) {
                        group.leave()
                    }
                }
                group.notify(queue: .main) { [weak self] in
                    guard let self, self.sessionID == session, self.webView === view else {
                        completion()
                        return
                    }
                    self.hydratedHosts.insert(host)
                    completion()
                }
            }
        }
    }

    #endif

    func reloadLoginFromChrome() {
        #if !RETAINED_NAVIGATION_PROBE
        guard let target = currentURL ?? webView?.url else { return }
        teardownWebView()
        open(url: target)
        #endif
    }

    func close() {
        teardownWebView()
        currentURL = nil
        locationLabel.stringValue = ""
        clearNotice()
        updateNavigationControls()
    }

    private func teardownWebView() {
        sessionID += 1
        loadGeneration += 1
        titleObservation?.invalidate()
        titleObservation = nil
        urlObservation?.invalidate()
        urlObservation = nil
        hydratedHosts.removeAll()
        if let existing = webView {
            existing.stopLoading()
            existing.navigationDelegate = nil
            existing.uiDelegate = nil
            existing.removeFromSuperview()
        }
        webView = nil
    }

    private func showNotice(_ message: String) {
        noticeLabel.stringValue = message
        noticeBar.isHidden = false
        noticeHeightConstraint.constant = 22
    }

    private func clearNotice() {
        noticeLabel.stringValue = ""
        noticeBar.isHidden = true
        noticeHeightConstraint.constant = 0
    }

    private func updateLocationDisplay() {
        let url = webView?.url ?? currentURL
        let host = url?.host ?? url?.absoluteString ?? ""
        let title = (webView?.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !title.isEmpty && !host.isEmpty {
            locationLabel.stringValue = "\(host) · \(title)"
        } else if !host.isEmpty {
            locationLabel.stringValue = host
        } else {
            locationLabel.stringValue = title
        }
        locationLabel.toolTip = url?.absoluteString
    }

    private func updateNavigationControls() {
        backButton.isEnabled = webView?.canGoBack ?? false
        forwardButton.isEnabled = webView?.canGoForward ?? false
        #if RETAINED_NAVIGATION_PROBE
        reloadLoginButton.isEnabled = false
        openInChromeButton.isEnabled = false
        #else
        let hasURL = (currentURL ?? webView?.url) != nil
        reloadLoginButton.isEnabled = hasURL
        openInChromeButton.isEnabled = hasURL
        #endif
    }

    @objc private func goBack() { webView?.goBack() }
    @objc private func goForward() { webView?.goForward() }
    @objc private func reloadLoginClicked() { reloadLoginFromChrome() }
    @objc private func openInChromeClicked() {
        guard let url = currentURL ?? webView?.url else { return }
        _ = chromeOpener(url)
    }
    @objc private func toggleExpandClicked() {
        onToggleExpand?()
    }
    @objc private func closeClicked() {
        close()
        onClose?()
    }
    @objc private func profileChanged() {
        if let dir = profilePopup.selectedItem?.representedObject as? String {
            selectedProfile = dir
            defaults.set(dir, forKey: Self.profileDefaultsKey)
        }
        if currentURL != nil {
            reloadLoginFromChrome()
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard webView === self.webView, let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        #if RETAINED_NAVIGATION_PROBE
        decisionHandler(url.absoluteString == "about:blank" ? .allow : .cancel)
        #else
        let scheme = url.scheme?.lowercased() ?? ""
        // Never allow internal bundled commandcenter:// or local file:// URLs inside the side-panel browser.
        if scheme == "commandcenter" || scheme == "file" {
            decisionHandler(.cancel)
            return
        }
        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if !isMainFrame {
            decisionHandler(["https", "http", "about", "data", "blob"].contains(scheme) ? .allow : .cancel)
            return
        }
        if scheme == "about" {
            decisionHandler(.allow)
            return
        }
        guard ExternalLinks.allowed(url.absoluteString, localOrigins: localSourceOrigins()) != nil else {
            showNotice("Blocked navigation to unsupported scheme.")
            decisionHandler(.cancel)
            return
        }
        if scheme == "https", let host = url.host?.lowercased(), !hydratedHosts.contains(host) {
            let session = sessionID
            let profile = selectedProfile
            hydrateCookies(for: url, host: host, profile: profile, in: webView, session: session) { [weak self] in
                guard let self, self.sessionID == session, self.webView === webView else {
                    decisionHandler(.cancel)
                    return
                }
                decisionHandler(.allow)
            }
            return
        }
        decisionHandler(.allow)
        #endif
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        if let url = webView.url, url.scheme != "about" {
            currentURL = url
        }
        updateLocationDisplay()
        updateNavigationControls()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard webView === self.webView else { return }
        updateLocationDisplay()
        updateNavigationControls()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        showNotice("Could not load page: \(error.localizedDescription)")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard webView === self.webView else { return }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled { return }
        showNotice("Navigation error: \(error.localizedDescription)")
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        #if !RETAINED_NAVIGATION_PROBE
        if navigationAction.targetFrame == nil,
           let url = navigationAction.request.url,
           ExternalLinks.allowed(url.absoluteString, localOrigins: localSourceOrigins()) != nil {
            open(url: url)
        }
        #endif
        return nil
    }
}
