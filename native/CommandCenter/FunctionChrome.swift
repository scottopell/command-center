import AppKit

private final class RefreshButton:NSButton {
    override var acceptsFirstResponder:Bool {false}
}

// REQ-SH-018, REQ-NV-012: host-owned identity and navigation, outside document scrolling.
final class FunctionChrome: NSView {
    let back=NSButton(title:"",target:nil,action:nil)
    let mnemonic=NSTextField(labelWithString:"")
    let title=NSTextField(labelWithString:"")
    let context=NSTextField(labelWithString:"")
    let previous=NSButton(title:"‹ Previous",target:nil,action:nil)
    let next=NSButton(title:"Next ›",target:nil,action:nil)
    let position=NSTextField(labelWithString:"")
    let refresh:NSButton=RefreshButton(title:"Refresh",target:nil,action:nil)
    private let browsing=NSStackView()

    override init(frame:NSRect) {
        super.init(frame:frame)
        wantsLayer=true;layer?.backgroundColor=NSColor(calibratedRed:0.12,green:0.15,blue:0.18,alpha:1).cgColor
        setAccessibilityRole(.toolbar);setAccessibilityLabel("Function identity and navigation")
        mnemonic.font = .monospacedSystemFont(ofSize:13,weight:.medium)
        mnemonic.textColor=NSColor(calibratedRed:1,green:0.69,blue:0.24,alpha:1)
        title.font = .monospacedSystemFont(ofSize:12,weight:.regular)
        context.font=title.font;context.textColor = .secondaryLabelColor
        for label in [title,context] {label.lineBreakMode = .byTruncatingTail;label.setContentCompressionResistancePriority(.defaultLow,for:.horizontal)}
        for label in [mnemonic,title,context] {label.maximumNumberOfLines=1;label.cell?.usesSingleLineMode=true}
        mnemonic.setContentCompressionResistancePriority(.required,for:.horizontal)
        title.setContentHuggingPriority(.defaultHigh,for:.horizontal)
        context.setContentHuggingPriority(.defaultLow,for:.horizontal)
        browsing.setContentHuggingPriority(.required,for:.horizontal);browsing.setContentCompressionResistancePriority(.required,for:.horizontal)
        browsing.orientation = .horizontal;browsing.alignment = .centerY;browsing.spacing=8
        for button in [back,previous,next,refresh] {button.bezelStyle = .rounded;button.controlSize = .small;button.font = .monospacedSystemFont(ofSize:12,weight:.regular);button.refusesFirstResponder=true;button.setContentCompressionResistancePriority(.required,for:.horizontal)}
        back.image=NSImage(systemSymbolName:"chevron.left",accessibilityDescription:"Back")?.withSymbolConfiguration(NSImage.SymbolConfiguration(pointSize:11,weight:.medium))
        back.imagePosition = .imageOnly;back.imageScaling = .scaleNone;back.isBordered=false
        back.setAccessibilityLabel("Back");back.toolTip="Back · ⌘["
        previous.toolTip="Previous item · ⌘⌥↑";next.toolTip="Next item · ⌘⌥↓"
        position.font = .monospacedSystemFont(ofSize:11,weight:.regular);position.textColor = .secondaryLabelColor
        position.setContentCompressionResistancePriority(.required,for:.horizontal)
        [previous,position,next].forEach{browsing.addArrangedSubview($0)}
        let row=NSStackView(views:[back,mnemonic,title,context,browsing,refresh]);row.orientation = .horizontal;row.alignment = .centerY;row.distribution = .fill;row.spacing=14;row.detachesHiddenViews=true
        row.translatesAutoresizingMaskIntoConstraints=false;addSubview(row)
        NSLayoutConstraint.activate([back.widthAnchor.constraint(equalToConstant:28),back.heightAnchor.constraint(equalToConstant:26),row.leadingAnchor.constraint(equalTo:leadingAnchor,constant:14),row.trailingAnchor.constraint(equalTo:trailingAnchor,constant:-14),row.centerYAnchor.constraint(equalTo:centerYAnchor),title.widthAnchor.constraint(lessThanOrEqualToConstant:300)])
        refresh.toolTip="Refresh Screen · ⌘R"
        updateRefresh()
    }
    required init?(coder:NSCoder){fatalError("Use init(frame:)")}
    func updateRefresh(available:Bool=false,busy:Bool=false,enabled:Bool=false) {
        refresh.isHidden = !available;refresh.isEnabled=enabled
        refresh.title=busy ? "Refreshing…" : "Refresh"
    }
    func update(mnemonic:String,title:String,context:String,index:Int,count:Int,previousEnabled:Bool,nextEnabled:Bool) {
        self.mnemonic.stringValue=mnemonic;self.title.stringValue=title;self.title.toolTip=title
        self.context.stringValue=context;self.context.toolTip=context
        browsing.isHidden=count==0
        position.stringValue=count>0 ? "\(index) of \(count) loaded" : ""
        previous.isEnabled=previousEnabled;next.isEnabled=nextEnabled
    }
}
