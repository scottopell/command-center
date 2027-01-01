import AppKit
import CoreFoundation
import WebKit
import QuartzCore

final class Shell: NSObject, NSTextFieldDelegate, WKNavigationDelegate, NSMenuItemValidation {
    let window: CommandCenterWindow
    let command = NSTextField()
    private var commandFieldOwnership=CommandFieldOwnership()
    let commandFrame = CommandInputFrame()
    let autocompleteButton = NSButton()
    let functionToolbar = FunctionToolbar(frame:.zero)
    let functionChrome = FunctionChrome(frame:.zero)
    private var launcherHeight:NSLayoutConstraint!
    private var chromeHeight:NSLayoutConstraint!
    let content = NSView()
    let browserDivider = BrowserDividerView()
    let browserPanel: BrowserPanel
    var contentTrailingToBase: NSLayoutConstraint!
    var contentTrailingToDivider: NSLayoutConstraint!
    var browserWidthConstraint: NSLayoutConstraint!
    var browserLeadingToBase: NSLayoutConstraint!
    private(set) var browserOpen = false
    private(set) var browserExpanded = false
    var backButton:NSButton {functionChrome.back}
    let status = NSTextField(labelWithString: "READY · Enter a function mnemonic")
    let overlay = NSTextField(labelWithString: "")
    let suggestions = NSStackView()
    let suggestionPanel = NSView()
    var suggestionHeight: NSLayoutConstraint!
    let capture = Capture(frame: .zero)
    let backend: Backend
    let externalOpener: (URL)->Bool
    let clipboardWriter: (String)->Bool
    var sourceMenuPresenter: (NSMenu,NSPoint,NSView)->Void = { menu,point,view in
        _ = menu.popUp(positioning:nil,at:point,in:view)
    }
    let resources:NativeResources
    var catalog:FunctionCatalog
    var sdkRuntime:SDKRuntime
    var runtimeError:String?
    var entries = [(String,String)]()
    let collector:DiagnosticsCollector
    let transientNotice=NSTextField(labelWithString:"")
    var packsButton:NSButton {functionToolbar.managementButton}
    var packsTimer:Timer?
    var management:PackManagement?
    var readingFindHandoff:ReadingFindHandoff?
    var readingFindReplayEvent:NSEvent?
    var readingFindHandoffDelay:((ReadingFindAction)->DispatchTimeInterval)?
    private var repeatingReaderEscape=false
    var active: Invocation? { didSet {if oldValue !== active{readingFindHandoff=nil}} }
    var web: FunctionWebView? { didSet {
        if oldValue !== web{readingFindHandoff=nil;active?.readingFindState=ReadingFindState()}
        window.activeFunctionView=web
    } }
    // A lost web process leaves a Back destination with an error, not a live document.
    struct CoveredFunction {
        let invocation: Invocation
        var view: FunctionWebView?
    }
    private(set) var covered=[CoveredFunction]()
    var totalDepth:Int { covered.reduce(active?.entryDepth ?? 0){$0+$1.invocation.entryDepth} }
    private var backRoute:RetainedNavigation.BackRoute {
        RetainedNavigation.backRoute(active:active,hasView:web != nil,hasParent:!covered.isEmpty)
    }
    var canGoBack:Bool {backRoute != .unavailable}
    var commandShowsLaunch:Bool {commandFieldOwnership.showsLaunch(command.stringValue,for:active)}

    private func displayLaunchCommand(_ invocation:Invocation) {
        if command.stringValue != invocation.commandText {command.stringValue=invocation.commandText}
        commandFieldOwnership.showLaunch(for:invocation)
    }
    var eventMonitor: Any?
    var clickMonitor: Any?
    var visibilityObservers=[NSObjectProtocol]()
    var samples = [[String:Any]]()
    var launched = 0, retired = 0
    var suggestionMatches = [String]()
    var selectedSuggestion = -1
    var completionRequested = false
    var commandError: String?
    let amber = NSColor(calibratedRed:0.98,green:0.72,blue:0.18,alpha:1)
    let commandOrange = NSColor(calibratedRed:1,green:0.61,blue:0.16,alpha:1)
    let commandErrorColor = NSColor(calibratedRed:1,green:0.43,blue:0.33,alpha:1)

    #if !RETAINED_NAVIGATION_PROBE
    convenience init(backend: Backend = Backend(), clipboardWriter: @escaping (String)->Bool = { value in NSPasteboard.general.clearContents();return NSPasteboard.general.setString(value,forType:.string) }, externalOpener: @escaping (URL)->Bool = { NSWorkspace.shared.open($0) }, cookieReader: ChromeCookieReader = ChromeCookieReader(), defaults: UserDefaults = .standard) {
        self.init(resources:.application,backend:backend,clipboardWriter:clipboardWriter,externalOpener:externalOpener,cookieReader:cookieReader,defaults:defaults)
    }
    #endif

    init(resources:NativeResources,backend:Backend,clipboardWriter:@escaping (String)->Bool,externalOpener:@escaping (URL)->Bool,cookieReader:ChromeCookieReader,defaults:UserDefaults,showWindow:Bool=true) {
        self.resources=resources
        self.catalog=resources.catalog
        self.sdkRuntime=resources.runtime
        self.backend = backend
        self.collector=DiagnosticsCollector(directory:backend.directory)
        self.externalOpener = externalOpener
        self.clipboardWriter = clipboardWriter
        self.browserPanel = BrowserPanel(cookieReader: cookieReader, externalOpener: externalOpener, defaults: defaults)
        window = CommandCenterWindow(contentRect:NSRect(x:0,y:0,width:1280,height:850),styleMask:[.titled,.closable,.miniaturizable,.resizable],backing:.buffered,defer:false)
        super.init()
        browserPanel.localSourceOrigins = { [weak self] in self?.catalog.localSourceOrigins ?? [] }
        browserPanel.onToggleExpand = { [weak self] in self?.toggleBrowserExpanded() }
        browserPanel.onClose = { [weak self] in self?.hideBrowserPanel() }
        browserDivider.onDragDelta = { [weak self] delta in self?.resizeBrowserPanel(by: delta) }
        functionToolbar.onLaunch={ [weak self] mnemonic in
            guard let self=self,self.active==nil else{return};self.launchFunction(mnemonic)
        }
        window.title = "CommandCenter"; window.minSize = NSSize(width:930,height:620); window.center()
        window.backgroundColor = NSColor(calibratedWhite:0.04,alpha:1)
        reloadCatalog()
        build()
        window.functionArea=content
        window.functionFocusLost = { [weak self] in self?.cancelReadingFindHandoff() }
        window.selectionCompleted = { [weak self] in
            guard let self=self,let i=self.active,i.allowsMutation else{return}
            let entry=i.entryID,transition=i.transition
            let literal=String(data:try! JSONSerialization.data(withJSONObject:entry,options:.fragmentsAllowed),encoding:.utf8)!
            self.web?.evaluateJavaScript("window.commandCenterHost.selectAllDisplay(\(literal))") { [weak self] _,error in
                guard let self=self,self.active?.transition==transition,self.active?.allowsMutation==true else{return}
                if let error=error{self.refuse("Could not copy selected text: \(self.reason(error))")}
            }
        }
        eventMonitor = NSEvent.addLocalMonitorForEvents(matching:.keyDown) { [weak self] event in
            guard let self=self, event.window === self.window else { return event }
            if event === self.readingFindReplayEvent {return event}
            if event.keyCode == 53 { self.escape(repeated:event.isARepeat);return nil }
            if event.modifierFlags.contains(.command),event.charactersIgnoringModifiers == "[" {
                self.backShortcut();return nil
            }
            if self.handleReadingFindKey(event) { return nil }
            return event
        }
        clickMonitor = NSEvent.addLocalMonitorForEvents(matching:[.leftMouseDown,.rightMouseDown,.otherMouseDown]) { [weak self] event in
            guard let self=self, event.window === self.window else { return event }
            self.cancelReadingFindHandoff()
            guard event.type == .leftMouseDown else{return event}
            if !self.suggestionPanel.isHidden && self.suggestionPanel.bounds.contains(self.suggestionPanel.convert(event.locationInWindow,from:nil)) { return event }
            if !self.commandFrame.bounds.contains(self.commandFrame.convert(event.locationInWindow,from:nil)) { self.hideSuggestions() }
            if self.browserOpen && self.browserPanel.bounds.contains(self.browserPanel.convert(event.locationInWindow,from:nil)) {
                self.pauseFunction()
                return event
            }
            guard let invocation=self.active else { return event }
            if self.backButton.isEnabled,self.backButton.bounds.contains(self.backButton.convert(event.locationInWindow,from:nil)) {
                self.goBack(pointerResume:true);return nil
            }
            let point=self.content.convert(event.locationInWindow,from:nil)
            if self.content.bounds.contains(point) {
                self.resumeFunction()
                if !invocation.allowsMutation { self.refuse("Still loading: typing is captured; pointer actions are available after handoff."); return nil }
            }
            return event
        }
        showEmpty(); focusCommand()
        if showWindow { window.makeKeyAndOrderFront(nil) }
        // REQ-ST-002: a brief trip away permanently excludes an unfinished sample.
        for (name,object) in [(NSApplication.didResignActiveNotification,NSApp as AnyObject),(NSWindow.didChangeOcclusionStateNotification,window as AnyObject)] {
            visibilityObservers.append(NotificationCenter.default.addObserver(forName:name,object:object,queue:.main){[weak self] _ in
                if name==NSApplication.didResignActiveNotification{self?.cancelReadingFindHandoff()}
                self?.active?.measurement?.observeVisibility()
            })
        }
        for name in [NSWindow.didResignKeyNotification,NSWindow.willBeginSheetNotification] {
            visibilityObservers.append(NotificationCenter.default.addObserver(forName:name,object:window,queue:.main){[weak self] _ in self?.cancelReadingFindHandoff()})
        }
        packsTimer=Timer.scheduledTimer(withTimeInterval:2,repeats:true){[weak self] _ in self?.refreshPackBadge()}
    }
    deinit {packsTimer?.invalidate();for observer in visibilityObservers{NotificationCenter.default.removeObserver(observer)};if let monitor=eventMonitor{NSEvent.removeMonitor(monitor)};if let monitor=clickMonitor{NSEvent.removeMonitor(monitor)} }
    func escape(repeated:Bool=false) {
        // Only a reader Escape is asynchronous. Its repeats must not become a
        // second press, even after the handoff has moved the responder.
        if repeated && repeatingReaderEscape {return}
        repeatingReaderEscape=dismissReadingFind()
        if repeatingReaderEscape {return}
        if commandFocused { cancel();hideSuggestions() } else { focusCommand() }
    }
    func build() {
        let base=window.contentView!; base.wantsLayer=true
        // REQ-SH-001/003/017: one function input, a launcher toolbar, and overlaid autocomplete.
        command.font = .monospacedSystemFont(ofSize:16,weight:.medium)
        command.textColor=commandOrange;command.backgroundColor=NSColor(calibratedWhite:0.06,alpha:1)
        command.delegate=self;command.target=self;command.action=#selector(execute);command.focusRingType = .none
        command.isBezeled=false;command.isBordered=false;command.drawsBackground=false
        commandFrame.input=command;commandFrame.wantsLayer=true
        commandFrame.layer?.backgroundColor=command.backgroundColor?.cgColor
        commandFrame.layer?.borderWidth=1;commandFrame.layer?.borderColor=commandOrange.cgColor
        command.maximumNumberOfLines=1;command.cell?.usesSingleLineMode=true
        updateCommandFeedback()
        let bar=NSStackView(views:[commandFrame]);bar.orientation = .horizontal;bar.alignment = .centerY;bar.distribution = .fill
        bar.edgeInsets=NSEdgeInsets(top:8,left:12,bottom:8,right:12)
        command.setContentHuggingPriority(.init(1),for:.horizontal)
        command.setContentCompressionResistancePriority(.init(1),for:.horizontal)
        commandFrame.setContentHuggingPriority(.init(1),for:.horizontal)
        commandFrame.setContentCompressionResistancePriority(.defaultLow,for:.horizontal)
        suggestions.orientation = .vertical;suggestions.spacing=2;suggestions.alignment = .leading
        suggestions.edgeInsets=NSEdgeInsets(top:5,left:5,bottom:5,right:5)
        suggestionPanel.wantsLayer=true;suggestionPanel.layer?.backgroundColor=NSColor(calibratedWhite:0.075,alpha:1).cgColor
        suggestionPanel.layer?.borderColor=commandOrange.withAlphaComponent(0.65).cgColor;suggestionPanel.layer?.borderWidth=1
        suggestionPanel.isHidden=true
        status.font = .monospacedSystemFont(ofSize:11,weight:.regular);status.textColor=amber;status.lineBreakMode = .byTruncatingTail
        content.wantsLayer=true;content.layer?.backgroundColor=NSColor(calibratedWhite:0.035,alpha:1).cgColor
        overlay.font = .monospacedSystemFont(ofSize:17,weight:.medium);overlay.textColor=amber;overlay.maximumNumberOfLines=0;overlay.alignment = .center
        capture.shell=self; capture.isRichText=false;capture.isAutomaticQuoteSubstitutionEnabled=false;capture.isAutomaticDashSubstitutionEnabled=false;capture.isAutomaticSpellingCorrectionEnabled=false;capture.drawsBackground=false;capture.textColor = .clear
        browserDivider.isHidden=true;browserPanel.isHidden=true
        [bar,functionToolbar,functionChrome,content,browserDivider,browserPanel,status,transientNotice,capture,suggestionPanel].forEach{ $0.translatesAutoresizingMaskIntoConstraints=false;base.addSubview($0) }
        content.addSubview(overlay);overlay.translatesAutoresizingMaskIntoConstraints=false
        backButton.target=self;backButton.action=#selector(pointerBack)
        functionChrome.previous.target=self;functionChrome.previous.action=#selector(previousSibling)
        functionChrome.next.target=self;functionChrome.next.action=#selector(nextSibling)
        functionChrome.refresh.target=self;functionChrome.refresh.action=#selector(refreshScreen)
        packsButton.target=self;packsButton.action=#selector(showPackManagement);packsButton.refusesFirstResponder=true
        transientNotice.font = .monospacedSystemFont(ofSize:11,weight:.medium);transientNotice.textColor=commandOrange
        transientNotice.setContentHuggingPriority(.required,for:.horizontal)
        transientNotice.setContentCompressionResistancePriority(.required,for:.horizontal)
        commandFrame.addSubview(command);command.translatesAutoresizingMaskIntoConstraints=false
        autocompleteButton.image=NSImage(systemSymbolName:"chevron.down",accessibilityDescription:"Show functions")
        autocompleteButton.setAccessibilityLabel("Show functions");autocompleteButton.toolTip="Browse functions"
        autocompleteButton.isBordered=false;autocompleteButton.refusesFirstResponder=true;autocompleteButton.contentTintColor=commandOrange
        autocompleteButton.target=self;autocompleteButton.action=#selector(toggleAutocomplete)
        commandFrame.addSubview(autocompleteButton);autocompleteButton.translatesAutoresizingMaskIntoConstraints=false
        suggestionPanel.addSubview(suggestions);suggestions.translatesAutoresizingMaskIntoConstraints=false
        suggestionHeight=suggestionPanel.heightAnchor.constraint(equalToConstant:10)
        contentTrailingToBase=content.trailingAnchor.constraint(equalTo:base.trailingAnchor)
        contentTrailingToDivider=content.trailingAnchor.constraint(equalTo:browserDivider.leadingAnchor)
        browserWidthConstraint=browserPanel.widthAnchor.constraint(equalToConstant:560)
        browserLeadingToBase=browserPanel.leadingAnchor.constraint(equalTo:base.leadingAnchor)
        launcherHeight=functionToolbar.heightAnchor.constraint(equalToConstant:34)
        chromeHeight=functionChrome.heightAnchor.constraint(equalToConstant:0)
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo:base.topAnchor),bar.leadingAnchor.constraint(equalTo:base.leadingAnchor),bar.trailingAnchor.constraint(equalTo:base.trailingAnchor),bar.heightAnchor.constraint(equalToConstant:50),commandFrame.heightAnchor.constraint(equalToConstant:32),commandFrame.widthAnchor.constraint(greaterThanOrEqualToConstant:240),
            commandFrame.leadingAnchor.constraint(equalTo:bar.leadingAnchor,constant:12),commandFrame.trailingAnchor.constraint(equalTo:bar.trailingAnchor,constant:-12),
            command.leadingAnchor.constraint(equalTo:commandFrame.leadingAnchor,constant:10),command.trailingAnchor.constraint(equalTo:autocompleteButton.leadingAnchor,constant:-6),command.centerYAnchor.constraint(equalTo:commandFrame.centerYAnchor),command.heightAnchor.constraint(equalToConstant:command.intrinsicContentSize.height),
            autocompleteButton.trailingAnchor.constraint(equalTo:commandFrame.trailingAnchor,constant:-5),autocompleteButton.centerYAnchor.constraint(equalTo:commandFrame.centerYAnchor),autocompleteButton.widthAnchor.constraint(equalToConstant:26),autocompleteButton.heightAnchor.constraint(equalToConstant:26),
            suggestionPanel.topAnchor.constraint(equalTo:bar.bottomAnchor,constant:-1),suggestionPanel.leadingAnchor.constraint(equalTo:commandFrame.leadingAnchor),suggestionPanel.trailingAnchor.constraint(equalTo:commandFrame.trailingAnchor),suggestionHeight,
            suggestions.topAnchor.constraint(equalTo:suggestionPanel.topAnchor),suggestions.bottomAnchor.constraint(equalTo:suggestionPanel.bottomAnchor),suggestions.leadingAnchor.constraint(equalTo:suggestionPanel.leadingAnchor),suggestions.trailingAnchor.constraint(equalTo:suggestionPanel.trailingAnchor),
            functionToolbar.topAnchor.constraint(equalTo:bar.bottomAnchor),functionToolbar.leadingAnchor.constraint(equalTo:base.leadingAnchor),functionToolbar.trailingAnchor.constraint(equalTo:base.trailingAnchor),launcherHeight,
            functionChrome.topAnchor.constraint(equalTo:functionToolbar.bottomAnchor),functionChrome.leadingAnchor.constraint(equalTo:base.leadingAnchor),functionChrome.trailingAnchor.constraint(equalTo:base.trailingAnchor),chromeHeight,
            content.topAnchor.constraint(equalTo:functionChrome.bottomAnchor),content.leadingAnchor.constraint(equalTo:base.leadingAnchor),contentTrailingToBase,content.bottomAnchor.constraint(equalTo:status.topAnchor,constant:-5),
            browserDivider.topAnchor.constraint(equalTo:functionChrome.bottomAnchor),browserDivider.bottomAnchor.constraint(equalTo:status.topAnchor,constant:-5),browserDivider.trailingAnchor.constraint(equalTo:browserPanel.leadingAnchor),browserDivider.widthAnchor.constraint(equalToConstant:5),
            browserPanel.topAnchor.constraint(equalTo:functionChrome.bottomAnchor),browserPanel.bottomAnchor.constraint(equalTo:status.topAnchor,constant:-5),browserPanel.trailingAnchor.constraint(equalTo:base.trailingAnchor),browserWidthConstraint,
            status.leadingAnchor.constraint(equalTo:base.leadingAnchor,constant:12),status.trailingAnchor.constraint(equalTo:transientNotice.leadingAnchor,constant:-12),status.bottomAnchor.constraint(equalTo:base.bottomAnchor,constant:-7),
            overlay.centerXAnchor.constraint(equalTo:content.centerXAnchor),overlay.centerYAnchor.constraint(equalTo:content.centerYAnchor),overlay.widthAnchor.constraint(lessThanOrEqualTo:content.widthAnchor,constant:-70),
            transientNotice.trailingAnchor.constraint(equalTo:base.trailingAnchor,constant:-12),transientNotice.centerYAnchor.constraint(equalTo:status.centerYAnchor),
            capture.leadingAnchor.constraint(equalTo:base.leadingAnchor),capture.bottomAnchor.constraint(equalTo:base.bottomAnchor),capture.widthAnchor.constraint(equalToConstant:1),capture.heightAnchor.constraint(equalToConstant:1)
        ]); updateSuggestions()
    }
    var browserFocused: Bool {
        guard browserOpen, let responder = window.firstResponder as? NSView else { return false }
        return responder === browserPanel || responder.isDescendant(of: browserPanel)
    }
    #if RETAINED_NAVIGATION_PROBE
    func openProbeBrowserPanel() {
        showBrowserPanel()
        browserPanel.loadProbePage()
    }
    #else
    private func openBrowser(_ url: URL) {
        showBrowserPanel()
        browserPanel.open(url: url)
    }
    #endif
    private func showBrowserPanel() {
        if !browserOpen {
            browserOpen = true
            browserExpanded = false
            browserPanel.setExpanded(false)
            content.isHidden = false
            browserDivider.isHidden = false
            browserPanel.isHidden = false
            if let base = window.contentView {
                let target = max(440, min(base.bounds.width * 0.50, base.bounds.width - 360))
                browserWidthConstraint.constant = target
            }
            browserLeadingToBase.isActive = false
            browserWidthConstraint.isActive = true
            contentTrailingToBase.isActive = false
            contentTrailingToDivider.isActive = true
            window.contentView?.layoutSubtreeIfNeeded()
        }
    }
    func toggleBrowserExpanded() {
        setBrowserExpanded(!browserExpanded)
    }
    func setBrowserExpanded(_ expanded: Bool) {
        guard browserOpen, browserExpanded != expanded else { return }
        browserExpanded = expanded
        browserPanel.setExpanded(expanded)
        if expanded {
            pauseFunction()
            contentTrailingToDivider.isActive = false
            contentTrailingToBase.isActive = false
            browserWidthConstraint.isActive = false
            browserLeadingToBase.isActive = true
            content.isHidden = true
            browserDivider.isHidden = true
        } else {
            browserLeadingToBase.isActive = false
            browserWidthConstraint.isActive = true
            contentTrailingToBase.isActive = false
            contentTrailingToDivider.isActive = true
            content.isHidden = false
            browserDivider.isHidden = false
        }
        window.contentView?.layoutSubtreeIfNeeded()
    }
    @objc func closeBrowser() {
        browserPanel.close()
        hideBrowserPanel()
    }
    private func hideBrowserPanel() {
        guard browserOpen else { return }
        browserOpen = false
        browserExpanded = false
        browserPanel.setExpanded(false)
        browserLeadingToBase.isActive = false
        browserWidthConstraint.isActive = true
        contentTrailingToDivider.isActive = false
        contentTrailingToBase.isActive = true
        content.isHidden = false
        browserDivider.isHidden = true
        browserPanel.isHidden = true
        window.contentView?.layoutSubtreeIfNeeded()
    }
    private func resizeBrowserPanel(by delta: CGFloat) {
        guard browserOpen, !browserExpanded, let base = window.contentView else { return }
        let maxWidth = max(360, base.bounds.width - 360)
        browserWidthConstraint.constant = max(360, min(maxWidth, browserWidthConstraint.constant + delta))
    }
    var commandFocused: Bool {
        if window.firstResponder === command { return true }
        if let editor=command.currentEditor(),window.firstResponder === editor { return true }
        return false
    }
    func controlTextDidBeginEditing(_ obj: Notification) {
        pauseFunction()
        if let editor=command.currentEditor() as? NSTextView {
            editor.isAutomaticQuoteSubstitutionEnabled=false;editor.isAutomaticDashSubstitutionEnabled=false
            editor.isAutomaticTextReplacementEnabled=false;editor.isAutomaticSpellingCorrectionEnabled=false
            editor.insertionPointColor=commandOrange
            editor.textColor=commandOrange
            editor.selectedTextAttributes=[.backgroundColor:commandOrange.withAlphaComponent(0.25),.foregroundColor:commandOrange]
        }
        hideSuggestions()
    }
    func controlTextDidEndEditing(_ obj: Notification) { hideSuggestions() }
    func controlTextDidChange(_ obj: Notification) { commandFieldOwnership.userEdited();clearCommandError();normalizeCommand();completionRequested=false;selectedSuggestion = -1;updateSuggestions() }
    func normalizeCommand() {
        let raw=command.stringValue,upper=raw.uppercased()
        guard raw != upper else{return}
        let editor=command.currentEditor() as? NSTextView
        if editor?.hasMarkedText()==true{return}
        let selected=editor?.selectedRange() ?? NSRange(location:raw.utf16.count,length:0)
        let value=raw as NSString
        let start=min(selected.location,value.length),end=min(selected.location+selected.length,value.length)
        let location=value.substring(to:start).uppercased().utf16.count
        let length=value.substring(with:NSRange(location:start,length:end-start)).uppercased().utf16.count
        command.stringValue=upper
        editor?.setSelectedRange(NSRange(location:location,length:length))
    }
    // REQ-SH-001/002: an idle field is blank; only explicit error feedback uses placeholder rendering.
    func updateCommandFeedback() {
        command.placeholderAttributedString=commandError.map{NSAttributedString(string:$0,attributes:[.foregroundColor:commandErrorColor,.font:command.font!])}
    }
    // REQ-SH-003: explicit discovery never replaces the retained launch command or draft.
    @objc func toggleAutocomplete() {
        let close = !suggestionPanel.isHidden && completionRequested
        if !commandFocused{focusCommand()}
        if close{hideSuggestions();return}
        completionRequested=true;selectedSuggestion = -1;updateSuggestions()
    }
    func hideSuggestions() { suggestionPanel.isHidden=true;selectedSuggestion = -1;completionRequested=false }
    func clearCommandError() {
        guard commandError != nil else{return}
        commandError=nil;commandFrame.layer?.borderColor=commandOrange.cgColor;updateCommandFeedback()
    }
    // REQ-SH-002: feedback occupies the empty input, ready for immediate correction.
    func showCommandError(_ mnemonic:String,message:String?=nil) {
        commandFieldOwnership.userEdited()
        command.stringValue=""
        commandError=message ?? "UNKNOWN FUNCTION: \(mnemonic) · TYPE ANOTHER COMMAND"
        commandFrame.layer?.borderColor=commandErrorColor.cgColor
        updateCommandFeedback();hideSuggestions();focusCommand()
    }
    func control(_ control:NSControl,textView:NSTextView,doCommandBy selector:Selector)->Bool {
        if selector == #selector(NSResponder.moveDown(_:)) { chooseSuggestion(1);return true }
        if selector == #selector(NSResponder.moveUp(_:)) { chooseSuggestion(-1);return true }
        if selector == #selector(NSResponder.moveRight(_:)) {
            let selection=textView.selectedRange()
            if selection.length==0 && NSMaxRange(selection)==textView.string.utf16.count {
                completionRequested=command.stringValue.trimmingCharacters(in:.whitespaces).isEmpty;updateSuggestions()
                if selectedSuggestion<0 { chooseSuggestion(1) }
                return !suggestionPanel.isHidden
            }
        }
        if selector == #selector(NSResponder.insertTab(_:)) {
            if suggestionPanel.isHidden,active != nil,commandShowsLaunch { resumeFunction();return true }
            if selectedSuggestion>=0 { completeSuggestion() }
            else if !command.stringValue.isEmpty { chooseSuggestion(1);completeSuggestion() }
            else { resumeFunction() }
            return true
        }
        if selector == #selector(NSResponder.insertNewline(_:)) { if selectedSuggestion>=0 { completeSuggestion() };execute();return true }
        return false
    }
    func chooseSuggestion(_ delta:Int) {
        if suggestionPanel.isHidden { completionRequested=command.stringValue.trimmingCharacters(in:.whitespaces).isEmpty;updateSuggestions() }
        guard !suggestionMatches.isEmpty else{return}
        selectedSuggestion=selectedSuggestion<0 ? (delta>0 ? 0 : suggestionMatches.count-1) : (selectedSuggestion+delta+suggestionMatches.count)%suggestionMatches.count
        updateSuggestions(keep:true)
    }
    func completeSuggestion() { guard selectedSuggestion>=0,selectedSuggestion<suggestionMatches.count else{return};commandFieldOwnership.userEdited();clearCommandError();command.stringValue=suggestionMatches[selectedSuggestion]+" ";hideSuggestions() }
    func updateSuggestions(keep:Bool=false) {
        suggestions.arrangedSubviews.forEach{suggestions.removeArrangedSubview($0);$0.removeFromSuperview()}
        let raw=command.stringValue.trimmingCharacters(in:.whitespaces),query=raw.lowercased()
        let parts=command.stringValue.drop(while:{$0.isWhitespace}).split(maxSplits:1,omittingEmptySubsequences:false,whereSeparator:{$0.isWhitespace})
        let hasTail=parts.count>1 && entries.contains{$0.0==parts[0].uppercased()}
        let matches=entries.filter{completionRequested || (!hasTail && !query.isEmpty && ($0.0.lowercased().contains(query) || $0.1.lowercased().contains(query)))}
        suggestionMatches=matches.map{$0.0}
        guard commandFocused,!matches.isEmpty else{hideSuggestions();return}
        for (i,item) in matches.enumerated() {
            let button=NSButton(title:"  \(item.0)    \(item.1.uppercased())",target:self,action:#selector(selectSuggestion(_:)))
            button.identifier=NSUserInterfaceItemIdentifier(item.0);button.isBordered=false;button.refusesFirstResponder=true
            button.alignment = .left;button.font = .monospacedSystemFont(ofSize:13,weight:.medium)
            button.attributedTitle=NSAttributedString(string:button.title,attributes:[.foregroundColor:commandOrange,.font:button.font!])
            button.wantsLayer=true;button.layer?.backgroundColor=(i==selectedSuggestion ? commandOrange.withAlphaComponent(0.16) : NSColor.clear).cgColor
            suggestions.addArrangedSubview(button)
            button.widthAnchor.constraint(equalTo:suggestions.widthAnchor,constant:-10).isActive=true
            button.heightAnchor.constraint(equalToConstant:32).isActive=true
        }
        suggestionHeight.constant=CGFloat(matches.count*34+8);suggestionPanel.isHidden=false
    }
    func launchFunction(_ mnemonic:String) {clearCommandError();command.stringValue=mnemonic;focusCommand();execute()}
    @objc func selectSuggestion(_ sender:NSButton) {launchFunction(sender.identifier!.rawValue)}
    @objc func execute() {
        let acceptedAt=ProcessInfo.processInfo.systemUptime
        reloadCatalog(reconcile:false)
        normalizeCommand()
        guard let parsed=Command(command.stringValue) else { focusCommand();return }
        guard entries.contains(where:{$0.0==parsed.mnemonic}) else { showCommandError(parsed.mnemonic);return }
        guard let target=catalog.commands.first(where:{$0.mnemonic==parsed.mnemonic}) else{showCommandError(parsed.mnemonic);return}
        if let reason=runtimeError ?? target.unavailableReason {showCommandError(parsed.mnemonic,message:reason);return}
        if target.apiEpoch != sdkRuntime.manifest.apiEpoch {showCommandError(parsed.mnemonic,message:"Update required: rebuild this function for API epoch \(sdkRuntime.manifest.apiEpoch).");return}
        clearCommandError()
        let submitted=command.stringValue.trimmingCharacters(in:.whitespacesAndNewlines)
        retire()
        launch(parsed,target:target,submitted:submitted,acceptedAt:acceptedAt)
    }
    // The caller must already have retired or covered the old document.
    func launch(_ parsed:Command,target:FunctionCatalog.Command,submitted:String,acceptedAt:Double,ownsInput:Bool=true,replaceCommand:Bool=true,pending:PendingText=PendingText()) {
        // A fresh launch that takes input (including a provider restart) must be visible.
        if ownsInput,browserExpanded {setBrowserExpanded(false)}
        let runtime:SDKRuntime, readingDirectory:URL?
        #if RETAINED_NAVIGATION_PROBE
        readingDirectory=nil;runtime=sdkRuntime
        #else
        readingDirectory=parsed.mnemonic==target.mnemonic ? resources.readingControlsDirectory(for:target,dataDirectory:backend.directory) : nil
        // The private reader binding and its UI must come from the same build.
        // Leave all other functions on the runtime selected by the catalog.
        if readingDirectory != nil,sdkRuntime.manifest.fingerprint != resources.runtime.manifest.fingerprint {
            runtime=(try? SDKRuntime.selected(in:backend.directory,descriptor:nil,bundled:resources.runtime)) ?? resources.runtime
        } else {runtime=sdkRuntime}
        #endif
        let uiDirectory=readingDirectory ?? target.directory(in:resources.directory)
        let invocation=Invocation(parsed.mnemonic,parsed.tail,commandText:submitted,started:acceptedAt,commands:catalog.commands,
            supportsRetainedNavigation:runtime.manifest.supportsRetainedNavigation,supportsReadingControls:readingDirectory != nil)
        window.functionCanOwnFocus=false;active=invocation;launched+=1
        invocation.apiEpoch=runtime.manifest.apiEpoch
        invocation.runtimeFingerprint=runtime.manifest.fingerprint
        invocation.ownsInput=ownsInput;invocation.pending=pending
        beginMeasurement(invocation,kind:"launch",started:acceptedAt)
        updateBackControl()
        if replaceCommand{displayLaunchCommand(invocation)}
        hideSuggestions();overlay.stringValue="\(parsed.mnemonic) · Loading…";overlay.isHidden=false
        status.stringValue=ownsInput ? "\(parsed.mnemonic) · Capturing text + Tab · Return/actions refused until ready" : "COMMAND FOCUS · Escape cancels \(parsed.mnemonic) · click the function to return"
        if ownsInput{window.makeFirstResponder(capture)}
        // REQ-SH-006: native loading destination is independent of WebKit/process warmup.
        window.displayIfNeeded();let milliseconds=(ProcessInfo.processInfo.systemUptime-invocation.started)*1000
        samples.append(["generation":invocation.id,"function":invocation.mnemonic,"visualMs":milliseconds])
        if samples.count>200 { samples.removeFirst(samples.count-200) }
        guard active === invocation else{return}
        let configuration=WKWebViewConfiguration()
        #if RETAINED_NAVIGATION_PROBE
        configuration.websiteDataStore = .nonPersistent()
        #endif
        configuration.setURLSchemeHandler(Assets(directory:uiDirectory,runtime:runtime),forURLScheme:"commandcenter")
        configuration.userContentController.add(Bridge(self,invocation.id),name:"commandCenter")
        let view=FunctionWebView(frame:content.bounds,configuration:configuration);view.autoresizingMask=[.width,.height];view.navigationDelegate=self;view.underPageBackgroundColor=NSColor(calibratedWhite:0.035,alpha:1);web=view
        view.translatesAutoresizingMaskIntoConstraints=false
        content.addSubview(view,positioned:.below,relativeTo:overlay)
        NSLayoutConstraint.activate([view.leadingAnchor.constraint(equalTo:content.leadingAnchor),view.trailingAnchor.constraint(equalTo:content.trailingAnchor),view.topAnchor.constraint(equalTo:content.topAnchor),view.bottomAnchor.constraint(equalTo:content.bottomAnchor)])
        let launchURL=RetainedNavigation.launchURL(parsed,supportsRetainedNavigation:invocation.supportsRetainedNavigation)
        // Advertise host controls without re-encoding the command tail. The SDK decides which screens opt in.
        var components=URLComponents(url:launchURL,resolvingAgainstBaseURL:false)!
        var query=components.percentEncodedQueryItems ?? []
        query.append(URLQueryItem(name:"screenRefresh",value:"1"))
        #if !RETAINED_NAVIGATION_PROBE
        query.append(URLQueryItem(name:"sourceMenu",value:"1"))
        if invocation.supportsReadingControls {query.append(URLQueryItem(name:"readingControls",value:"1"))}
        query.append(URLQueryItem(name:"openBrowser",value:"1"))
        #endif
        components.percentEncodedQueryItems=query
        let initialURL=components.url!
        view.initialDocumentURL=initialURL
        view.load(URLRequest(url:initialURL))
        presentFunction()
    }
    func pauseFunction() {
        cancelReadingFindHandoff()
        window.functionCanOwnFocus=false
        guard let invocation=active else{return};invocation.ownsInput=false;invocation.revokeRefreshGrant();web?.keyboardAllowed=false;updateBackControl()
        web?.evaluateJavaScript("window.commandCenterHost?.pause()",completionHandler:nil)
    }
    @objc func focusCommand() {
        let returning = !commandFocused
        pauseFunction();window.makeFirstResponder(command)
        let length=command.stringValue.utf16.count
        let selectLaunch=returning && active != nil && commandShowsLaunch
        command.currentEditor()?.selectedRange=selectLaunch ? NSRange(location:0,length:length) : NSRange(location:length,length:0)
        hideSuggestions()
        status.stringValue=active==nil ? "READY · Enter a function mnemonic" : "COMMAND FOCUS · Escape cancels \(active!.mnemonic) · click the function to return"
    }
    @objc func resumeClicked() { resumeFunction() }
    @objc func pointerBack() { goBack(pointerResume:true) }
    @objc func backShortcut() {
        if browserFocused {browserPanel.webView?.goBack()}
        else {goBack(pointerResume:false)}
    }
    func validateMenuItem(_ item:NSMenuItem) -> Bool {
        if item.action == #selector(backShortcut){return browserFocused ? browserPanel.webView?.canGoBack == true : canGoBack}
        if item.action == #selector(refreshScreen){return functionChrome.refresh.isEnabled && window.isKeyWindow}
        if item.action == #selector(previousSibling){return functionChrome.previous.isEnabled}
        if item.action == #selector(nextSibling){return functionChrome.next.isEnabled}
        return true
    }
    // REQ-NV-012: controls show only bounded position metadata and never queue work.
    func updateBackControl() {
        let i=active
        functionToolbar.isHidden=i != nil;launcherHeight.constant=i==nil ? 34 : 0
        functionChrome.isHidden=i==nil;chromeHeight.constant=i==nil ? 0 : 40
        backButton.isEnabled=canGoBack
        guard let i=i else{
            functionChrome.previous.isEnabled=false;functionChrome.next.isEnabled=false
            functionChrome.updateRefresh()
            return
        }
        let title=i.contracts[i.mnemonic]?.title ?? i.mnemonic
        let ready=i.allowsMutation,index=i.siblingIndex,count=i.siblingCount
        functionChrome.update(mnemonic:i.mnemonic,title:title,context:i.entryContext,index:index,count:count,previousEnabled:ready && index>1,nextEnabled:ready && index<count)
        functionChrome.updateRefresh(available:i.refreshState.available,busy:i.refreshState.busy,enabled:web != nil && i.canRefresh)
    }
    @objc func previousSibling(){moveSibling(-1)}
    @objc func nextSibling(){moveSibling(1)}
    @objc func refreshScreen() {
        guard let i=active,let view=web,let requestToken=i.consumeRefreshGrant() else{return}
        let transition=i.transition
        // Disable immediately; only the SDK can publish the busy state or grant another click.
        updateBackControl()
        view.callAsyncJavaScript("return window.commandCenterHost.refresh(entry,transition,requestToken)",arguments:["entry":transition.entry,"transition":transition.token,"requestToken":requestToken],in:nil,in:.page) { [weak self,weak i,weak view] result in
            guard let self=self,let i=i,let view=view,self.displays(i,in:view,at:transition),
                  i.allowsMutation,i.latestRefreshRequestToken==requestToken else{return}
            switch result {
            case .success(let value) where (value as? Bool)==true: break
            case .success: self.refuse("Refresh is no longer available for this screen.")
            case .failure(let error): self.refuse("Refresh: \(self.reason(error))")
            }
        }
    }
    func moveSibling(_ direction:Int){
        guard let i=active,i.allowsMutation,(direction == -1 && i.siblingIndex>1)||(direction == 1 && i.siblingIndex<i.siblingCount) else{return}
        web?.evaluateJavaScript("window.commandCenterHost.step(\(direction))",completionHandler:nil)
    }
    func goBack(pointerResume:Bool) {
        guard let i=active else{return}
        let route=backRoute
        guard route != .unavailable else{return}
        let input=RetainedNavigation.backInput(pointerResume:pointerResume,commandFocused:commandFocused,fieldIsLaunchText:commandShowsLaunch)
        if route == .retainedDocument {
            guard let parent=covered.popLast() else{return}
            retireCurrent()
            active=parent.invocation;web=parent.view
            if input.replaceCommand{displayLaunchCommand(parent.invocation)}
            reveal(parent.invocation,ownsInput:input.resume)
            return
        }
        guard let view=web else{return}
        // A legacy document posts entryRequest but does not acknowledge back().
        // Let that message drive the pop, whether it arrives before or after completion.
        let request=i.beginNavigation(.back)
        guard request != nil || !i.supportsRetainedNavigation else{return}
        cancelReadingFindHandoff()
        let resume = i.supportsRetainedNavigation ? input.resume : pointerResume
        if resume {
            if browserExpanded {setBrowserExpanded(false)}
            hideSuggestions();i.ownsInput=true;window.functionCanOwnFocus=false;view.keyboardAllowed=false
            window.makeFirstResponder(capture)
        }
        // A positive acknowledgment from a capable runtime keeps Back locked
        // until entryRequest arrives, regardless of WebKit callback order.
        let transition=i.transition
        updateBackControl()
        view.evaluateJavaScript("window.commandCenterHost.back()") { [weak self,weak i,weak view] result,error in
            guard let self=self,let i=i,let view=view,self.displays(i,in:view,at:transition) else{return}
            if let request=request {
                guard i.isAwaiting(request,at:transition) else{return}
                if error==nil,(result as? Bool)==true{return}
                self.releaseBack(request,on:i)
            }
            if let error=error{self.refuse("Back: \(self.reason(error))")}
        }
    }
    private func releaseBack(_ request:NavigationHandshake,on invocation:Invocation) {
        guard invocation.finishNavigation(request) else{return}
        updateBackControl()
        if invocation.phase == .error{presentErrorActions()}
        else if invocation.ownsInput{resumeFunction()}
    }
    private func displays(_ invocation:Invocation,in view:FunctionWebView,at transition:EntryTransition) -> Bool {
        active === invocation && web === view && invocation.transition==transition
    }
    func reveal(_ invocation:Invocation,ownsInput:Bool) {
        cancelReadingFindHandoff()
        if ownsInput,browserExpanded {setBrowserExpanded(false)}
        invocation.prepareReveal(UUID().uuidString);invocation.ownsInput=ownsInput
        window.functionCanOwnFocus=false
        if ownsInput{hideSuggestions();window.makeFirstResponder(capture)}
        clearCapture()
        guard let view=web else{fail("The retained function's web process ended. Go Back or relaunch the command.",invocation);return}
        view.keyboardAllowed=false;view.isHidden=false
        beginMeasurement(invocation,kind:"back")
        status.stringValue=ownsInput ? "\(invocation.mnemonic) · Capturing text + Tab · Returning…" : "COMMAND FOCUS · Escape cancels \(invocation.mnemonic) · click the function to return"
        overlay.stringValue="\(invocation.mnemonic) · Returning…";overlay.isHidden=false;updateBackControl()
        let transition=invocation.transition
        view.callAsyncJavaScript("window.commandCenterHost.reveal(token)",arguments:["token":transition.token],in:nil,in:.page) { [weak self,weak invocation,weak view] result in
            guard let self=self,let invocation=invocation,let view=view,self.displays(invocation,in:view,at:transition),invocation.phase != .error else{return}
            if case .failure(let error)=result{self.fail("Return: \(self.reason(error))",invocation)}
        }
        presentFunction()
    }
    func resumeFunction() {
        hideSuggestions()
        if browserExpanded { setBrowserExpanded(false) }
        guard let invocation=active,invocation.phase != .error else { window.makeFirstResponder(capture);return }
        invocation.ownsInput=true
        if invocation.navigationHandshake != nil {window.makeFirstResponder(capture);return}
        if invocation.phase == .interactive,let view=web {
            view.callAsyncJavaScript("window.commandCenterHost.activate(token)",arguments:["token":invocation.transitionToken],in:nil,in:.page,completionHandler:nil)
            ownInteractiveFunctionInput(invocation,in:view)
        } else { window.makeFirstResponder(capture);drain(invocation) }
    }
    func ownInteractiveFunctionInput(_ invocation:Invocation,in view:FunctionWebView) {
        hideSuggestions()
        window.functionCanOwnFocus=true;view.keyboardAllowed=true;_ = window.makeFirstResponder(view);updateBackControl()
        presentInteractiveStatus(invocation)
    }
    private func presentInteractiveStatus(_ invocation:Invocation) {
        let hint=invocation.readingFindState.open ? "Escape closes Find" : "Escape → command; Escape in command → cancel"
        status.stringValue="\(invocation.mnemonic) · Interactive · \(hint)"
    }
    func append(_ text:String) { guard let i=active,i.canCaptureInput else{return};i.pending.append(text);updateCaptureStatus() }
    func tab() { guard let i=active,i.canCaptureInput else{return};i.pending.tab();updateCaptureStatus() }
    func backspace() { guard let i=active,i.canCaptureInput else{return};if !i.pending.backspace(){refuse("Backspace cannot cross a pending field boundary.")}else{updateCaptureStatus()} }
    func updateCaptureStatus() { guard let i=active else{return};status.stringValue="\(i.mnemonic) · Captured \(i.pending.segments.joined().count) characters / \(i.pending.segments.count) fields · loading" }
    func compositionChanged() { if let i=active,i.ownsInput,i.viewReady,!i.inFlight,i.phase == .draining { drain(i) } }
    func refuse(_ message:String) { status.stringValue=message }
    // Validate before revoking authority; the asynchronous cover belongs only to this entry transition.
    func pushFunction(_ message:[String:Any],from source:Invocation) {
        guard let parsed=RetainedNavigation.target(message) else{refuseEntry("Invalid function target.");return}
        guard RetainedNavigation.canPush(totalDepth:totalDepth) else{refuseEntry(RetainedNavigation.limitMessage);return}
        reloadCatalog()
        guard active === source else{return}
        guard runtimeError==nil,RetainedNavigation.canRetain(source:source,destination:sdkRuntime.manifest) else{
            refuseEntry("Opening another function here requires an updated CommandCenter runtime. The current screen is unchanged.");return
        }
        guard let admitted=availableTarget(parsed.mnemonic),let view=web else{
            refuseEntry("Function \(parsed.mnemonic) is unavailable. The current screen is unchanged.");return
        }
        let transition=source.transition,acceptedAt=ProcessInfo.processInfo.systemUptime
        let revision=RetainedNavigation.TargetRevision(admitted)
        guard let request=source.beginNavigation(.cover) else{refuseEntry("Navigation requires the active interactive screen.");return}
        cancelReadingFindHandoff()
        window.functionCanOwnFocus=false;view.keyboardAllowed=false
        window.makeFirstResponder(capture);updateBackControl()
        view.evaluateJavaScript("window.commandCenterHost.cover()") { [weak self,weak source,weak view] _,error in
            guard let self=self,let source=source,let view=view,
                  self.displays(source,in:view,at:transition),source.isAwaiting(request,at:transition) else{return}
            if let error=error{self.fail("Could not retain this screen: \(self.reason(error))",source);return}
            // Recheck the target and the selected runtime after cover. The source
            // can still reveal using its pinned runtime even if selection changed.
            self.reloadCatalog()
            guard self.displays(source,in:view,at:transition),source.finishNavigation(request) else{return}
            let commandFocused=self.commandFocused,ownsInput=source.ownsInput && !commandFocused
            guard RetainedNavigation.canRetain(source:source,destination:self.sdkRuntime.manifest),
                  let target=self.availableTarget(parsed.mnemonic),RetainedNavigation.TargetRevision(target)==revision else{
                self.reveal(source,ownsInput:ownsInput)
                self.showTransientNotice("Function \(parsed.mnemonic) changed or became unavailable.",seconds:5);return
            }
            let replaceCommand = !commandFocused && self.commandShowsLaunch
            // These segments were captured after native admission, for the destination.
            let pending=source.pending
            source.ownsInput=false;source.pending=PendingText();view.isHidden=true
            self.covered.append(CoveredFunction(invocation:source,view:view));self.active=nil;self.web=nil
            if !ownsInput{self.clearCapture()}
            let submitted=parsed.mnemonic+(parsed.tail.isEmpty ? "" : " "+parsed.tail)
            self.launch(parsed,target:target,submitted:submitted,acceptedAt:acceptedAt,ownsInput:ownsInput,replaceCommand:replaceCommand,pending:pending)
        }
    }
    func availableTarget(_ mnemonic:String) -> FunctionCatalog.Command? {
        guard runtimeError==nil else{return nil}
        return catalog.commands.first{$0.mnemonic==mnemonic && $0.unavailableReason==nil && $0.apiEpoch==sdkRuntime.manifest.apiEpoch}
    }
    func message(_ raw:Any,generation:String) {
        let i=active?.id==generation ? active : covered.first{$0.invocation.id==generation && $0.view != nil}?.invocation
        guard let i=i,i.phase != .retired,let message=raw as? [String:Any],let kind=message["kind"] as? String else{return}
        // Keep the delivery channel for prior requests, but covered documents cannot start work.
        func refuseStaleRequest() {
            if let id=message["id"] as? Int,["rpc","openExternal","openBrowser","copyReadingText"].contains(kind) {
                reply(id,["ok":false,"error":["code":"not_current","message":"This screen no longer has UI authority."]],generation)
            }
        }
        guard i === active,web != nil,i.navigationHandshake?.kind != .cover else{refuseStaleRequest();return}
        if kind == "entryRequest" {
            guard let entry=message["entryId"] as? String,let source=message["fromEntryId"] as? String,
                  let depth=message["depth"] as? Int,let intent=message["intent"] as? String else{return}
            guard i.matchesDisplay(entry:source,token:message["fromTransitionToken"]),
                  let token=message["transitionToken"] as? String,!token.isEmpty,token.utf8.count<=128,token != i.transitionToken else{return}
            admitEntry(i,entry:entry,source:source,depth:depth,intent:intent,token:token,kind:message["transitionKind"] as? String);return
        }
        if kind == "pushFunction" {
            // This command has no legacy tokenless sender.
            guard message["transitionToken"] as? String==i.transitionToken,
                  i.matchesDisplay(entry:message["entryId"],token:message["transitionToken"]) else{return}
            guard i.allowsMutation,!i.inFlight else{refuseEntry("Navigation requires the active interactive screen.");return}
            pushFunction(message,from:i);return
        }
        if kind == "rpc" {
            guard let entry=message["entryId"] as? String,!entry.isEmpty,entry.utf8.count<=128,
                  let id=message["id"] as? Int,let fn=message["function"] as? String,let op=message["operation"] as? String,
                  let mutation=i.contracts[fn]?.operations?[op] else{return}
            // Shared invocation queries may keep a descriptor from a popped
            // screen. Registry-declared reads do not gain UI mutation authority.
            if i.phase == .error {
                reply(id,["ok":false,"error":["code":"not_current","message":"This screen has failed."]],generation);return
            }
            if mutation && (!i.matchesDisplay(entry:entry,token:message["transitionToken"]) || !i.allowsMutation) {
                reply(id,["ok":false,"error":["code":"not_ready","message":"Mutations require the active interactive screen."]],generation);return
            }
            let started=ProcessInfo.processInfo.systemUptime,measurement=i.measurement
            var payload:[String:Any]=["function":fn,"operation":op,"input":message["input"] ?? [:]]
            if let epoch=i.apiEpoch{payload["apiEpoch"]=epoch}
            if let revision=i.contracts[fn]?.revision{payload["revision"]=revision}
            backend.request(payload, mutation:mutation) { [weak self] body in
                measurement?.operation(function:fn,operation:op,durationMs:(ProcessInfo.processInfo.systemUptime-started)*1000,outcome:(body["ok"] as? Bool)==true ? "success" : ((body["error"] as? [String:Any])?["code"] as? String ?? "error"))
                self?.reply(id,body,generation)
                // A write admitted while interactive can commit after its document is covered or retired.
                if mutation,(body["ok"] as? Bool)==true{self?.ownerCommitted(excluding:generation)}
            }
            return
        }
        guard i.matchesDisplay(entry:message["entryId"],token:message["transitionToken"]) else{refuseStaleRequest();return}
        switch kind {
        case "chrome":
            // Context is presentation only. Require a token even on the first display,
            // so a late message from a prior display of this same entry cannot win.
            guard message["transitionToken"] as? String==i.transitionToken,i.phase != .error,
                  let context=message["context"] as? String,context.utf8.count<=960,context.unicodeScalars.count<=240 else{return}
            i.setEntryContext(context);updateBackControl()
        case "refreshState":
            guard message["transitionToken"] as? String==i.transitionToken,i.phase != .error,
                  let available=message["available"] as? NSNumber,CFGetTypeID(available)==CFBooleanGetTypeID(),
                  let busy=message["busy"] as? NSNumber,CFGetTypeID(busy)==CFBooleanGetTypeID(),
                  let rawToken=message["requestToken"] else{return}
            let requestToken:Int?
            if rawToken is NSNull {requestToken=nil}
            else {
                guard available.boolValue,!busy.boolValue,let number=rawToken as? NSNumber,
                      CFGetTypeID(number) != CFBooleanGetTypeID(),
                      let token=Int(exactly:number.doubleValue),(1...9_007_199_254_740_991).contains(token) else{return}
                requestToken=token
            }
            i.setRefreshState(ScreenRefreshState(available:available.boolValue,busy:busy.boolValue,requestToken:requestToken));updateBackControl()
        case "readingState":
            guard i.supportsReadingControls,message["transitionToken"] as? String==i.transitionToken,i.phase != .error,
                  i.navigationHandshake == nil,let state=ReadingFindState(message) else{return}
            let openChanged=i.readingFindState.open != state.open
            i.readingFindState=state
            if !state.available {cancelReadingFindHandoff()}
            else if state.open,let handoff=readingFindHandoff,handoff.transition==i.transition {handoff.observeOpenFind()}
            if openChanged,i.allowsMutation,window.functionHasFirstResponder{presentInteractiveStatus(i)}
        case "copyReadingText":
            guard let id=message["id"] as? Int else{return}
            guard i.supportsReadingControls else{
                reply(id,["ok":false,"error":["code":"unavailable","message":"Reading controls are not available for this function."]],generation);return
            }
            guard message["transitionToken"] as? String==i.transitionToken,i.readingFindState.available,let view=web,
                  physicallyOwnsFunctionKeys(i,in:view) else{refuseStaleRequest();return}
            reply(id,ReadingTextCopy.reply(text:message["text"],write:clipboardWriter),generation)
        case "siblings":
            guard let index=message["index"] as? Int,let count=message["count"] as? Int,
                  (count==0 && index==0)||(1...200).contains(count) && (1...count).contains(index) else{return}
            i.siblingIndex=index;i.siblingCount=count;updateBackControl()
        case "copySelection":
            // REQ-SH-016: selection is ephemeral UI data, never a worker request.
            guard i.allowsMutation,let text=message["text"] as? String,!text.isEmpty else{return}
            guard text.utf8.count<=2*1024*1024 else{refuse("Selected text exceeds the 2 MiB clipboard limit.");return}
            if clipboardWriter(text){status.stringValue="Copied \(text.count) characters"}else{refuse("Could not copy selected text to the clipboard.")}
        case "sourceMenu":
            guard message["transitionToken"] as? String==i.transitionToken,i.allowsMutation,
                  let view=web,let raw=message["url"] as? String,
                  let x=message["x"] as? Double,let y=message["y"] as? Double,
                  x.isFinite,y.isFinite,x>=0,y>=0,x<view.bounds.width,y<view.bounds.height else{return}
            let bounds=view.bounds
            let point=NSPoint(x:bounds.minX+x,y:view.isFlipped ? bounds.minY+y : bounds.maxY-y)
            presentSourceMenu(raw,at:point,in:view,for:i)
        case "openExternal", "openBrowser":
            guard let id=message["id"] as? Int else{return}
            guard i.allowsMutation else{reply(id,["ok":false,"error":["code":"not_ready","message":"Open links after the function is interactive."]],generation);return}
            guard let raw=message["url"] as? String,let url=ExternalLinks.allowed(raw,localOrigins:catalog.localSourceOrigins) else{reply(id,["ok":false,"error":["code":"invalid_url","message":"Only HTTPS sources and registered local sources can be opened."]],generation);return}
            if kind == "openExternal" {
                let opened=externalOpener(url)
                reply(id,opened ? ["ok":true,"result":NSNull()] : ["ok":false,"error":["code":"unavailable","message":"The system could not open this link."]],generation)
                return
            }
            #if RETAINED_NAVIGATION_PROBE
            // Synthetic function fixtures must never start a browser session or use the network.
            reply(id,["ok":false,"error":["code":"unavailable","message":"The navigation probe does not open browser links."]],generation)
            #else
            openBrowser(url)
            reply(id,["ok":true,"result":NSNull()],generation)
            #endif
        case "viewReady":
            guard i.phase == .resolving,!i.viewReady,message["transitionToken"] as? String == i.transitionToken else{return}
            var phases=message["phases"] as? [String:Double] ?? [:];phases["nativeReadyMs"]=i.measurement?.elapsedMs ?? 0
            i.measurement?.context(["appActive":NSApp.isActive,"windowVisible":window.isVisible,"windowOcclusionVisible":window.occlusionState.contains(.visible),"renderOpportunity":message["renderOpportunity"] as? String ?? "unknown","documentVisibility":message["visibility"] as? String ?? "unknown"])
            i.measurement?.finish("ready",phases:phases)
            if i.transitionToken=="root",let index=samples.firstIndex(where:{$0["generation"] as? String==i.id}){samples[index]["readyMs"]=phases["nativeReadyMs"]}
            i.viewReady=true;overlay.isHidden=true;presentFunction();drain(i)
        case "error": guard i.phase != .error && i.phase != .retired else{return};fail(message["message"] as? String ?? "Function failed",i)
        case "refused": refuse(message["message"] as? String ?? "Action refused while loading")
        default: break
        }
    }
    func admitEntry(_ i:Invocation,entry:String,source:String,depth:Int,intent:String,token:String="root",kind:String?=nil) {
        guard active === i,let view=web,i.navigationHandshake?.kind != .cover,source==i.entryID else{return}
        let back=i.navigationHandshake.flatMap{$0.kind == .back ? $0 : nil}
        if intent == "push",!RetainedNavigation.canPush(totalDepth:totalDepth) {
            refuseEntry(RetainedNavigation.limitMessage);return
        }
        guard i.admitEntry(entry,from:source,depth:depth,kind:intent,token:token,coveredDepth:totalDepth-i.entryDepth) else {
            refuseEntry("Navigation refused: inactive entry or history limit.")
            if let back=back,intent == "back" {releaseBack(back,on:i)}
            return
        }
        cancelReadingFindHandoff()
        beginMeasurement(i,kind:kind == "sibling" ? "sibling" : intent)
        window.functionCanOwnFocus=false;web?.keyboardAllowed=false
        clearCapture()
        web?.isHidden=false;overlay.stringValue="\(i.mnemonic) · Loading…";overlay.isHidden=false
        updateBackControl()
        if i.ownsInput{window.makeFirstResponder(capture)}
        let transition=i.transition
        let json=String(data:try! JSONSerialization.data(withJSONObject:entry,options:.fragmentsAllowed),encoding:.utf8)!
        view.evaluateJavaScript("window.commandCenterHost.admitEntry(\(json))") { [weak self,weak i,weak view] _,error in
            guard let self=self,let i=i,let view=view,self.displays(i,in:view,at:transition),i.phase != .error else{return}
            if let error=error{self.fail("Entry admission: \(self.reason(error))",i)}
        }
        presentFunction()
    }
    func refuseEntry(_ message:String) {
        refuse(message)
        guard active?.supportsRetainedNavigation==true else{return}
        web?.callAsyncJavaScript("window.commandCenterHost?.refuseEntry?.(message)",arguments:["message":message],in:nil,in:.page,completionHandler:nil)
    }
    func reply(_ id:Int,_ body:[String:Any],_ generation:String) {
        let view=active?.id==generation ? web : covered.first{$0.invocation.id==generation}?.view
        guard let view=view,let data=try? JSONSerialization.data(withJSONObject:body),let json=String(data:data,encoding:.utf8) else{return}
        view.evaluateJavaScript("window.commandCenterHost.reply(\(id),\(json))",completionHandler:nil)
    }
    func ownerCommitted(excluding generation:String) {
        let targets=covered.filter{$0.invocation.id != generation}.compactMap{$0.view}+(active?.id != generation ? [web].compactMap{$0} : [])
        for view in targets {view.evaluateJavaScript("window.commandCenterHost?.ownerCommitted?.()",completionHandler:nil)}
    }
    func drain(_ i:Invocation) {
        guard active === i,let view=web,i.ownsInput,i.viewReady,!i.inFlight,i.navigationHandshake == nil,i.phase != .error,i.phase != .interactive else{return}
        i.phase = .draining;i.inFlight=true
        let transition=i.transition
        let batch=i.pending.take()
        view.callAsyncJavaScript("window.commandCenterHost.handoff(segments, token)",arguments:["segments":batch,"token":transition.token],in:nil,in:.page) { [weak self,weak i,weak view] result in
            guard let self=self,let i=i,let view=view,self.displays(i,in:view,at:transition),i.phase == .draining else{return};i.inFlight=false
            if case .failure(let error)=result {self.fail("Input handoff: \(self.reason(error))",i);return}
            i.focused=true
            guard i.ownsInput,i.navigationHandshake == nil else{return}
            if !i.pending.isEmpty { self.drain(i);return }
            if self.capture.hasMarkedText() { self.status.stringValue="Finish text composition to complete input handoff";return }
            i.inFlight=true
            view.callAsyncJavaScript("window.commandCenterHost.activate(token)",arguments:["token":transition.token],in:nil,in:.page) { [weak self,weak i,weak view] result in
                guard let self=self,let i=i,let view=view,self.displays(i,in:view,at:transition),i.phase == .draining else{return};i.inFlight=false
                if case .failure(let error)=result {self.fail(self.reason(error),i);return}
                guard i.navigationHandshake == nil else{return}
                guard i.ownsInput else{view.evaluateJavaScript("window.commandCenterHost.pause()",completionHandler:nil);return}
                if !i.pending.isEmpty {self.drain(i);return}
                if self.capture.hasMarkedText() {self.web?.evaluateJavaScript("window.commandCenterHost.pause()",completionHandler:nil);self.status.stringValue="Finish text composition to complete input handoff";return}
                i.phase = .interactive;self.window.functionCanOwnFocus=true;self.web?.keyboardAllowed=true;self.window.makeFirstResponder(self.web)
                self.presentInteractiveStatus(i)
                self.updateBackControl();self.presentFunction()
                if i.transitionToken=="root",let index=self.samples.firstIndex(where:{$0["generation"] as? String==i.id}) {
                    self.samples[index]["interactiveMs"]=(ProcessInfo.processInfo.systemUptime-i.started)*1000
                    self.samples[index]["windowVisible"]=self.window.isVisible
                    self.samples[index]["windowOcclusionVisible"]=self.window.occlusionState.contains(.visible)
                    self.samples[index]["windowKey"]=self.window.isKeyWindow
                    self.samples[index]["appActive"]=NSApp.isActive
                }
            }
        }
    }
    func presentFunction() {
        content.layoutSubtreeIfNeeded();web?.needsDisplay=true;window.contentView?.needsDisplay=true
        NSApp.updateWindows();window.displayIfNeeded();CATransaction.flush()
    }
    func reason(_ error:Error)->String { (error as NSError).userInfo["WKJavaScriptExceptionMessage"] as? String ?? error.localizedDescription }
    // REQ-SH-015: this opens externally without changing the function or side panel.
    private func presentSourceMenu(_ raw:String,at point:NSPoint,in view:FunctionWebView,for invocation:Invocation) {
        guard ExternalLinks.allowed(raw,localOrigins:catalog.localSourceOrigins) != nil else{
            refuse("Only HTTPS sources and registered local sources can be opened.");return
        }
        let transition=invocation.transition,menu=NSMenu()
        menu.autoenablesItems=false
        for (title,copy) in [("Open in browser",false),("Copy link",true)] {
            let target=SourceMenuAction { [weak self,weak invocation,weak view] in
                // Menu tracking runs a nested event loop; Back can even restore the same entry ID.
                guard let self=self,let invocation=invocation,let view=view,
                      self.displays(invocation,in:view,at:transition),invocation.allowsMutation else{return}
                guard let url=ExternalLinks.allowed(raw,localOrigins:self.catalog.localSourceOrigins) else{
                    self.refuse("This source is no longer allowed.");return
                }
                if copy {
                    if self.clipboardWriter(url.absoluteString) { self.status.stringValue="Copied link" }
                    else { self.refuse("Could not copy this link to the clipboard.") }
                } else if !self.externalOpener(url) {
                    self.refuse("The system could not open this link.")
                }
            }
            let item=NSMenuItem(title:title,action:#selector(SourceMenuAction.invoke(_:)),keyEquivalent:"")
            item.target=target;item.representedObject=target;menu.addItem(item)
        }
        sourceMenuPresenter(menu,point,view)
    }
    func webView(_ webView:WKWebView,decidePolicyFor navigationAction:WKNavigationAction,decisionHandler:@escaping(WKNavigationActionPolicy)->Void) {
        // Only this generation's initial document may load. An in-place reload would
        // retain its bridge generation while replacing the JS entry stack underneath it.
        guard let view=web,webView===view,navigationAction.targetFrame?.isMainFrame==true,
              RetainedNavigation.admitInitialDocument(navigationAction.request.url,expected:&view.initialDocumentURL) else{decisionHandler(.cancel);return}
        decisionHandler(.allow)
    }
    func fail(_ message:String,_ i:Invocation) {
        guard active === i else{return}
        cancelReadingFindHandoff()
        i.measurement?.finish("error");i.didFail(documentAlive:web != nil);clearCapture()
        window.functionCanOwnFocus=false;web?.keyboardAllowed=false;web?.isHidden=true
        overlay.stringValue="\(i.mnemonic) · ERROR\n\n\(message)";overlay.isHidden=false;updateBackControl()
        presentErrorActions()
        if i.ownsInput{window.makeFirstResponder(capture)}
    }
    private func presentErrorActions() {
        status.stringValue=canGoBack ? "Back → previous screen · Escape → command" : "Escape → command · Escape in command → cancel"
    }
    func webView(_ webView:WKWebView,didFailProvisionalNavigation navigation:WKNavigation!,withError error:Error) { if webView === web,let i=active{fail(error.localizedDescription,i)} }
    func webView(_ webView:WKWebView,didFail navigation:WKNavigation!,withError error:Error) { if webView === web,let i=active{fail(error.localizedDescription,i)} }
    func webViewWebContentProcessDidTerminate(_ webView:WKWebView) {
        if let view=web,webView===view,let invocation=active {
            web=nil;detach(view,dispose:false)
            fail("Function web process terminated. Go Back or relaunch the command.",invocation)
        } else if let index=covered.firstIndex(where:{$0.view===webView}),let view=covered[index].view {
            covered[index].view=nil;detach(view,dispose:false)
        }
    }
    func clearCapture() {capture.discardPendingComposition()}
    func retire() {
        let parents=covered;covered.removeAll()
        retireCurrent()
        for parent in parents.reversed(){retire(parent.invocation,view:parent.view)}
    }
    func retireCurrent() {
        window.functionCanOwnFocus=false
        let current=active,view=web
        active=nil;web=nil;updateBackControl();clearCapture()
        if let current=current{retire(current,view:view)}
    }
    func retire(_ invocation:Invocation,view:FunctionWebView?) {
        invocation.retire();retired+=1
        if let view=view{detach(view,dispose:true)}
    }
    // REQ-SH-011, REQ-FF-006: revoke identity first, detach immediately; no unload hook.
    func detach(_ view:FunctionWebView,dispose:Bool) {
        view.keyboardAllowed=false
        if dispose{view.evaluateJavaScript("window.commandCenterHost?.dispose()",completionHandler:nil)}
        view.stopLoading();view.configuration.userContentController.removeScriptMessageHandler(forName:"commandCenter")
        view.navigationDelegate=nil;view.removeFromSuperview()
    }
    func showEmpty() {overlay.stringValue="Enter a function to begin.\n\nEscape returns to command.\nEscape in command cancels the function.";overlay.isHidden=false;updateBackControl()}
    func cancel(preservingCommand:Bool=false) {
        if !preservingCommand{clearCommandError()}
        retire()
        if !preservingCommand{commandFieldOwnership.userEdited();command.stringValue=""}
        showEmpty()
        if preservingCommand && commandFocused{hideSuggestions();status.stringValue="READY · Enter a function mnemonic"}else{focusCommand()}
    }
    @objc func showDiagnostics() {
        guard let invocation=active else{presentDiagnostics(nil);return}
        guard let view=web else{presentDiagnostics(nil);return}
        let transition=invocation.transition
        view.evaluateJavaScript("window.commandCenterHost.diagnostics()") { [weak self,weak invocation,weak view] value,_ in
            guard let self=self,let invocation=invocation,let view=view,self.displays(invocation,in:view,at:transition),invocation.navigationHandshake?.kind != .cover else{return}
            self.presentDiagnostics(value as? [String:Any])
        }
    }
    func presentDiagnostics(_ framework:[String:Any]?) {
        var report:[String:Any]=["launched":launched,"retired":retired,"activeInvocations":covered.count+(active==nil ? 0 : 1),"attachedWebViews":content.subviews.filter{$0 is WKWebView}.count,"contentFrame":NSStringFromRect(content.frame),"webFrame":NSStringFromRect(web?.frame ?? .zero),"phase":active?.phase.rawValue ?? "empty","entryId":active?.entryID ?? "empty","depth":totalDepth,"samples":samples]
        if let framework=framework {
            var counts=[String:Int]()
            for key in ["queryCount","cachedBytes","maxResponseBytes","mutationCount","deliveryWaiters"] {
                if let value=framework[key] as? Int,value>=0{counts[key]=value}
            }
            let entries=(framework["entries"] as? [[String:Any]] ?? []).prefix(4).map { raw -> [String:Any] in
                var entry=[String:Any]()
                for key in ["id","screen","phase"]{if let value=raw[key] as? String{entry[key]=String(value.prefix(128))}}
                for key in ["ageMs","preparedMs","interactiveMs","sequenceIndex","sequenceCount"]{if let value=raw[key] as? Double,value.isFinite,value>=0{entry[key]=value}}
                entry["visible"]=raw["visible"] as? Bool ?? false;return entry
            }
            report["entries"]=entries;report["queryIndicators"]=counts
        }
        report["measurementLimits"]="Ownership and response-size indicators; not exact screen heap attribution or immediate process-memory reclamation."
        let data=try! JSONSerialization.data(withJSONObject:report,options:[.prettyPrinted,.sortedKeys]);let alert=NSAlert();alert.messageText="Invocation ownership diagnostics";alert.informativeText=String(data:data,encoding:.utf8)!;alert.runModal()
    }
    @objc func setIdentity() {
        let alert=NSAlert();alert.messageText="Local human identity";alert.informativeText="Used for human attribution and default employee requester. This is a local reference, not authentication."
        let email=NSTextField(frame:NSRect(x:0,y:36,width:360,height:24));email.placeholderString="name@example.com"
        let name=NSTextField(frame:NSRect(x:0,y:0,width:360,height:24));name.placeholderString="Display name"
        let box=NSView(frame:NSRect(x:0,y:0,width:360,height:64));box.addSubview(email);box.addSubview(name);alert.accessoryView=box;alert.addButton(withTitle:"Save");alert.addButton(withTitle:"Cancel")
        guard alert.runModal() == .alertFirstButtonReturn else{return}
        backend.request(["function":"DRQS","operation":"setIdentity","input":["id":email.stringValue,"name":name.stringValue]], mutation:true) { [weak self] result in
            if result["ok"] as? Bool==true {self?.status.stringValue="Identity saved · relaunch DRQS to use it"}else{self?.status.stringValue=(result["error"] as? [String:Any])?["message"] as? String ?? "Identity could not be saved"}
        }
    }
}

// NSMenuItem's target is weak; representedObject keeps the action alive while tracking.
private final class SourceMenuAction: NSObject {
    let action:()->Void
    init(_ action:@escaping ()->Void) { self.action=action }
    @objc func invoke(_ sender:Any?) { action() }
}
