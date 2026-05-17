/* main.js */
const { Plugin, ItemView, MarkdownRenderer, TFile, PluginSettingTab, Setting, Modal } = require('obsidian');

const VIEW_TYPE_CHAT_NOTE = "chat-note-view";

class ChatNoteView extends ItemView {
    constructor(leaf, plugin) {
        super(leaf);
        this.plugin = plugin; 
        this.currentLimit = 0; // 当前允许加载的最大条数上限
        this.isLoadingHistory = false; // 防止滚动重复触发的锁
        this.hasMoreHistory = true; // 标记是否还有更多历史数据可读
        
        // 移动端手势记录变量
        this.startY = 0;
    }

    getViewType() { return VIEW_TYPE_CHAT_NOTE; }
    getDisplayText() { return "随记聊天"; }

    async onOpen() {
        const container = this.contentEl;
        container.empty();
        container.addClass("chat-note-container");

        // 动态创建背景遮罩层
        this.bgLayer = container.createDiv({ cls: "chat-custom-bg-layer" });
        this.applyBackgroundSettings();

        this.messageContainer = container.createDiv({ cls: "chat-note-messages" });

        // 初始化当前加载上限为配置的单页数量
        this.currentLimit = this.plugin.settings.pageSize || 30;
        this.hasMoreHistory = true;

        // 1. 标准滚动条事件（用于已有滚动条的情况）
        this.messageContainer.addEventListener("scroll", async () => {
            if (this.messageContainer.scrollTop === 0 && !this.isLoadingHistory && this.hasMoreHistory) {
                await this.loadMoreHistory();
            }
        });

        // 2. PC端鼠标滚轮事件（用于没有滚动条时，强行向上滚动加载）
        this.messageContainer.addEventListener("wheel", async (e) => {
            if (this.messageContainer.scrollTop === 0 && e.deltaY < 0) {
                if (!this.isLoadingHistory && this.hasMoreHistory) {
                    await this.loadMoreHistory();
                }
            }
        });

        // 3. 移动端触摸事件（用于没有滚动条时，强行下拉屏幕加载）
        this.messageContainer.addEventListener("touchstart", (e) => {
            if (this.messageContainer.scrollTop === 0) {
                this.startY = e.touches[0].pageY;
            }
        }, { passive: true });

        this.messageContainer.addEventListener("touchmove", async (e) => {
            if (this.messageContainer.scrollTop === 0 && this.startY > 0) {
                const currentY = e.touches[0].pageY;
                if (currentY - this.startY > 30) {
                    this.startY = 0; 
                    if (!this.isLoadingHistory && this.hasMoreHistory) {
                        await this.loadMoreHistory();
                    }
                }
            }
        }, { passive: true });


        const inputContainer = container.createDiv({ cls: "chat-note-input-container" });
        const inputWrapper = inputContainer.createDiv({ cls: "chat-note-input-wrapper" });
        
        this.inputField = inputWrapper.createEl("textarea", {
            cls: "chat-note-input",
            placeholder: "输入随记，Enter 发送..."
        });

        this.inputField.addEventListener("input", () => this.adjustInputHeight());
        this.inputField.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                this.sendMessage();
            }
        });

        // 首次打开，强制滚动到最底部
        await this.refreshMessages(true);

        this.registerEvent(
            this.app.vault.on("modify", async (file) => {
                if (file instanceof TFile) {
                    const dailyNotesPlugin = this.app.internalPlugins.plugins["daily-notes"];
                    let folder = "";
                    if (dailyNotesPlugin && dailyNotesPlugin.enabled) {
                        folder = dailyNotesPlugin.instance.options.folder ? dailyNotesPlugin.instance.options.folder.trim() : "";
                    }
                    if (!folder || file.path.startsWith(folder)) {
                        if (this.refreshTimer) clearTimeout(this.refreshTimer);
                        this.refreshTimer = setTimeout(() => this.refreshMessages(false), 100);
                    }
                }
            })
        );
    }

    applyBackgroundSettings() {
        if (!this.bgLayer) return;
        const settings = this.plugin.settings;
        
        if (settings.bgUrl && settings.bgUrl.trim() !== "") {
            this.bgLayer.style.backgroundImage = `url('${settings.bgUrl.trim()}')`;
            this.bgLayer.style.opacity = settings.bgOpacity ?? 0.3;
            this.bgLayer.style.filter = `blur(${settings.bgBlur ?? 0}px)`;
            this.bgLayer.style.display = "block";
        } else {
            this.bgLayer.style.display = "none";
        }
    }

    adjustInputHeight() {
        this.inputField.style.height = "50px"; 
        const scrollHeight = this.inputField.scrollHeight;
        this.inputField.style.height = Math.min(scrollHeight, 180) + "px";
    }

    async getTodayFilePath() {
        const dailyNotesPlugin = this.app.internalPlugins.plugins["daily-notes"];
        let format = "YYYY-MM-DD";
        let folder = "";
        if (dailyNotesPlugin && dailyNotesPlugin.enabled) {
            const config = dailyNotesPlugin.instance.options;
            format = config.format || format;
            folder = config.folder ? config.folder.trim() : "";
        }
        const fileName = window.moment().format(format) + ".md";
        return folder ? `${folder}/${fileName}` : fileName;
    }

    async ensureFolderExists(filePath) {
        if (!filePath.includes("/")) return;
        const folderPath = filePath.substring(0, filePath.lastIndexOf("/"));
        
        if (this.app.vault.getAbstractFileByPath(folderPath)) return;

        const parts = folderPath.split("/");
        let currentPath = "";
        for (const part of parts) {
            if (!part) continue;
            currentPath = currentPath ? `${currentPath}/${part}` : part;
            if (!this.app.vault.getAbstractFileByPath(currentPath)) {
                await this.app.vault.createFolder(currentPath);
            }
        }
    }

    async sendMessage() {
        const text = this.inputField.value.trim();
        if (!text) return;

        const now = window.moment();
        const dateTimeStr = now.format("YYYY-MM-DD HH:mm:ss"); 
        const messageLine = `\n- **${dateTimeStr}** [todo] ${text}`;
        
        const dailyNotesPlugin = this.app.internalPlugins.plugins["daily-notes"];
        let dateFormat = "YYYY-MM-DD";
        if (dailyNotesPlugin && dailyNotesPlugin.enabled) {
            dateFormat = dailyNotesPlugin.instance.options.format || dateFormat;
        }

        // 🛠️ 优化点 1：根据日记插件的配置格式，动态决定全新文件顶部的 YAML date 深度
        let yamlDateStr = now.format("YYYY-MM-DD");
        if (!dateFormat.includes("D") && !dateFormat.includes("d")) {
            // 如果配置里没有天数（如 YYYY/MM），说明是月记，则 YAML 的 date 属性只保留到月
            yamlDateStr = now.format("YYYY-MM");
        }

        const filePath = await this.getTodayFilePath();
        let file = this.app.vault.getAbstractFileByPath(filePath);

        if (file instanceof TFile) {
            await this.app.vault.append(file, messageLine);
        } else {
            await this.ensureFolderExists(filePath);
            const defaultDailyTemplate = `---
date: ${yamlDateStr}
tags:
  - daily-notes
---

## 随记
${messageLine}`;

            await this.app.vault.create(filePath, defaultDailyTemplate);
        }

        this.inputField.value = "";
        this.adjustInputHeight();
        
        this.currentLimit = this.plugin.settings.pageSize || 30;
        this.hasMoreHistory = true;
        await this.refreshMessages(true);
    }

    // 触发加载更多历史
    async loadMoreHistory() {
        if (this.isLoadingHistory || !this.hasMoreHistory) return;
        this.isLoadingHistory = true;

        const previousScrollHeight = this.messageContainer.scrollHeight;

        const pageSize = this.plugin.settings.pageSize || 30;
        this.currentLimit += pageSize;

        await this.refreshMessages(false);

        const heightDifference = this.messageContainer.scrollHeight - previousScrollHeight;
        
        if (heightDifference > 0) {
            this.messageContainer.scrollTop = heightDifference;
        }

        setTimeout(() => {
            this.isLoadingHistory = false;
        }, 300);
    }

    async updateMessageInFile(targetFilePath, lineIndex, newText, action = "update") {
        const file = this.app.vault.getAbstractFileByPath(targetFilePath);
        if (!(file instanceof TFile)) return;

        const content = await this.app.vault.read(file);
        const lines = content.split("\n");
        
        if (action === "delete") {
            lines.splice(lineIndex, 1);
        } else {
            lines[lineIndex] = newText;
        }

        await this.app.vault.modify(file, lines.join("\n"));
        
        setTimeout(async () => {
            await this.refreshMessages(false);
        }, 50);
    }

    getFormatDateFromPath(file, format) {
        const cache = this.app.metadataCache.getFileCache(file);
        if (cache && cache.frontmatter && cache.frontmatter.date) {
            // 🛠️ 优化点 2：这里做一层安全格式化。即使 YAML 里的 date 是 "2026-05" 也能被 isValid 接收
            const rawYamlDate = String(cache.frontmatter.date).trim();
            const yamlDate = window.moment(rawYamlDate, ["YYYY-MM-DD", "YYYY-MM"], true);
            if (yamlDate.isValid()) {
                return yamlDate.format("YYYY-MM-DD");
            }
        }

        const fileName = file.basename; 
        const dateObj = window.moment(fileName, format, true); 
        
        if (dateObj.isValid()) {
            if (!format.includes("D") && !format.includes("d")) {
                const fileModifyDate = window.moment(file.stat.mtime);
                if (fileModifyDate.year() === dateObj.year() && fileModifyDate.month() === dateObj.month()) {
                    return fileModifyDate.format("YYYY-MM-DD");
                }
                return dateObj.startOf('month').format("YYYY-MM-DD");
            }
            return dateObj.format("YYYY-MM-DD");
        }

        return window.moment(file.stat.mtime).format("YYYY-MM-DD");
    }

    async refreshMessages(forceScrollToBottom = false) {
        if (!this.messageContainer) return;
        
        const isAtBottom = forceScrollToBottom || (this.messageContainer.scrollHeight - this.messageContainer.scrollTop <= this.messageContainer.clientHeight + 120);

        this.messageContainer.empty();

        const dailyNotesPlugin = this.app.internalPlugins.plugins["daily-notes"];
        let folderPath = "";
        let dateFormat = "YYYY-MM-DD";
        if (dailyNotesPlugin && dailyNotesPlugin.enabled) {
            folderPath = dailyNotesPlugin.instance.options.folder ? dailyNotesPlugin.instance.options.folder.trim() : "";
            dateFormat = dailyNotesPlugin.instance.options.format || dateFormat;
        }

        let files = this.app.vault.getMarkdownFiles();
        if (folderPath) {
            files = files.filter(f => f.path.startsWith(folderPath + "/"));
        }
        
        const fileDateMap = new Map();
        for (const file of files) {
            fileDateMap.set(file.path, this.getFormatDateFromPath(file, dateFormat));
        }

        files.sort((a, b) => {
            const dateStrA = fileDateMap.get(a.path);
            const dateStrB = fileDateMap.get(b.path);
            return dateStrA.localeCompare(dateStrB);
        });

        const regex = /-\s+\*\*([\d\s:-]+)\*\*\s+(?:\[(todo|doing|done)\]\s+)?(.*)/;
        let allMessages = [];

        for (const file of files) {
            const content = await this.app.vault.read(file);
            const lines = content.split("\n");
            let fileMessages = [];
            
            const fileDateStr = fileDateMap.get(file.path);

            for (let i = 0; i < lines.length; i++) {
                const match = regex.exec(lines[i]);
                if (match) {
                    const rawTimeStr = match[1].trim(); 
                    let finalDateStr = fileDateStr;
                    let finalTimeStr = rawTimeStr;

                    if (rawTimeStr.includes(' ')) {
                        const parts = rawTimeStr.split(' ');
                        finalDateStr = parts[0]; 
                        finalTimeStr = parts[1]; 
                    }

                    fileMessages.push({
                        lineIndex: i,
                        filePath: file.path,
                        dateStr: finalDateStr, 
                        time: finalTimeStr,    
                        fullTimeStr: rawTimeStr, 
                        status: match[2] || "todo",
                        markdownText: match[3],
                        rawLine: lines[i]
                    });
                }
            }
            allMessages = allMessages.concat(fileMessages);
        }

        allMessages.sort((a, b) => {
            const fullA = `${a.dateStr} ${a.time}`;
            const fullB = `${b.dateStr} ${b.time}`;
            return fullA.localeCompare(fullB);
        });

        if (allMessages.length <= this.currentLimit) {
            this.hasMoreHistory = false;
        } else {
            this.hasMoreHistory = true;
        }

        const displayMessages = allMessages.slice(-this.currentLimit);

        if (displayMessages.length === 0) {
            this.messageContainer.createEl("p", { text: "还没有随记，开始聊点什么吧~", cls: "chat-empty" });
            return;
        }

        if (this.hasMoreHistory) {
            const pageDivider = this.messageContainer.createDiv({ cls: "chat-page-divider" });
            pageDivider.createEl("span", { text: " 以上为更早的历史记录 ── 向上滚动加载 " });
        }

        const avatarSetting = this.plugin.settings.avatarUrl || "👤";
        const isUrlAvatar = avatarSetting.startsWith("http") || avatarSetting.startsWith("data:image");

        let lastDateStr = null;
        const todayStr = window.moment().format("YYYY-MM-DD");
        const yesterdayStr = window.moment().subtract(1, "days").format("YYYY-MM-DD");

        for (let idx = 0; idx < displayMessages.length; idx++) {
            const msg = displayMessages[idx];
            const { filePath, lineIndex, dateStr, time, fullTimeStr, status, markdownText } = msg;

            if (dateStr !== lastDateStr) {
                let dateDisplay = dateStr;
                const msgMoment = window.moment(dateStr, "YYYY-MM-DD");
                
                if (dateStr === todayStr) {
                    dateDisplay = "今天";
                } else if (dateStr === yesterdayStr) {
                    dateDisplay = "昨天";
                } else {
                    const isCurrentYear = msgMoment.year() === window.moment().year();
                    dateDisplay = isCurrentYear ? msgMoment.format("MM月DD日") : msgMoment.format("YYYY年MM月DD日");
                }

                const dateDivider = this.messageContainer.createDiv({ cls: "chat-date-divider" });
                dateDivider.createEl("span", { text: dateDisplay });
                lastDateStr = dateStr;
            }

            const msgItem = this.messageContainer.createDiv({ cls: `chat-item chat-status-${status}` });
            
            const avatar = msgItem.createDiv({ cls: "chat-avatar" });
            if (isUrlAvatar) {
                avatar.setText("");
                avatar.createEl("img", { attr: { src: avatarSetting } });
            } else {
                avatar.setText(avatarSetting);
            }

            const msgContentBox = msgItem.createDiv({ cls: "chat-content-box" });
            const metaRow = msgContentBox.createDiv({ cls: "chat-meta-row" });
            metaRow.createDiv({ text: time, cls: "chat-time" });

            const actionMenu = metaRow.createDiv({ cls: "chat-action-menu" });
            
            const statusLabel = status === "todo" ? "⏳ 待办" : status === "doing" ? "⚡ 进行" : "✅ 完成";
            const btnStatus = actionMenu.createEl("button", { text: statusLabel, cls: "chat-action-btn btn-status" });
            
            btnStatus.addEventListener("click", async () => {
                const nextStatus = status === "todo" ? "doing" : status === "doing" ? "done" : "todo";
                const newLine = `- **${fullTimeStr}** [${nextStatus}] ${markdownText}`;
                await this.updateMessageInFile(filePath, lineIndex, newLine);
            });

            const btnEdit = actionMenu.createEl("button", { text: "✏️ 编辑", cls: "chat-action-btn" });
            btnEdit.addEventListener("click", () => {
                new ChatEditModal(this.app, markdownText, async (newContent) => {
                    if (newContent && newContent.trim() !== "") {
                        const newLine = `- **${fullTimeStr}** [${status}] ${newContent.trim()}`;
                        await this.updateMessageInFile(filePath, lineIndex, newLine);
                    }
                }).open();
            });

            const btnDel = actionMenu.createEl("button", { text: "🗑️ 删除", cls: "chat-action-btn btn-del" });
            btnDel.addEventListener("click", async () => {
                if (confirm("确定要删除这条随记吗？")) {
                    await this.updateMessageInFile(filePath, lineIndex, null, "delete");
                }
            });

            const bubble = msgContentBox.createDiv({ cls: "chat-bubble" });
            
            if (status !== "todo") {
                const badgeText = status === "doing" ? "⚡ 进行中" : "✅ 已处理";
                bubble.createDiv({ text: badgeText, cls: `chat-bubble-badge badge-${status}` });
            }

            const markdownContainer = bubble.createDiv({ cls: "chat-markdown-body" });
            await MarkdownRenderer.renderMarkdown(markdownText, markdownContainer, filePath, this);
        }

        if (isAtBottom) {
            this.messageContainer.scrollTop = this.messageContainer.scrollHeight;
        }
    }
}

class ChatEditModal extends Modal {
    constructor(app, currentText, onSubmit) {
        super(app);
        this.currentText = currentText;
        this.onSubmit = onSubmit;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.createEl("h3", { text: "修改随记内容", cls: "chat-modal-title" });

        const textArea = contentEl.createEl("textarea", { cls: "chat-modal-textarea" });
        textArea.value = this.currentText;

        textArea.style.width = "100%";
        textArea.style.height = "120px";
        textArea.style.marginBottom = "15px";
        textArea.style.resize = "vertical";
        
        textArea.focus();
        textArea.setSelectionRange(this.currentText.length, this.currentText.length);

        const btnContainer = contentEl.createDiv({ cls: "chat-modal-buttons" });
        btnContainer.style.display = "flex";
        btnContainer.style.justifyContent = "flex-end";
        btnContainer.style.gap = "10px";

        const btnCancel = btnContainer.createEl("button", { text: "取消" });
        btnCancel.addEventListener("click", () => this.close());

        const btnSubmit = btnContainer.createEl("button", { text: "保存", cls: "mod-cta" });
        btnSubmit.addEventListener("click", () => {
            this.onSubmit(textArea.value);
            this.close();
        });

        textArea.addEventListener("keydown", (e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                this.onSubmit(textArea.value);
                this.close();
            }
        });
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
    }
}

class ChatNoteSettingTab extends PluginSettingTab {
    constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
    display() {
        const { containerEl } = this;
        containerEl.empty();
        containerEl.createEl("h2", { text: "Chat Journal 随记设置" });
        
        new Setting(containerEl)
            .setName("随记头像")
            .setDesc("设置聊天气泡的头像。支持输入本地 Emoji 或者网络图片链接")
            .addText(text => text
                .setPlaceholder("图片链接或 Emoji")
                .setValue(this.plugin.settings.avatarUrl)
                .onChange(async (value) => {
                    this.plugin.settings.avatarUrl = value.trim();
                    await this.plugin.saveSettings();
                    this.refreshActiveViews();
                }));

        containerEl.createEl("h3", { text: "高级与外观适配" });

        new Setting(containerEl)
            .setName("分页显示条数")
            .setDesc("随记窗口初始及单次向上加载的历史消息条数")
            .addSlider(slider => slider
                .setLimits(5, 50, 5)
                .setValue(this.plugin.settings.pageSize ?? 30)
                .setDynamicTooltip()
                .onChange(async (value) => {
                    this.plugin.settings.pageSize = value;
                    await this.plugin.saveSettings();
                    this.refreshActiveViews();
                }));

        new Setting(containerEl)
            .setName("启动时自动打开页面")
            .setDesc("当 Obsidian 启动完成时，自动在工作区中展开随记聊天窗口")
            .addToggle(toggle => toggle
                .setValue(this.plugin.settings.autoOpen ?? true)
                .onChange(async (value) => {
                    this.plugin.settings.autoOpen = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName("背景图片 URL")
            .setDesc("为随记流窗口设置自定义背景图片路径，支持网络图片或 base64")
            .addText(text => text
                .setPlaceholder("https://example.com/bg.png")
                .setValue(this.plugin.settings.bgUrl || "")
                .onChange(async (value) => {
                    this.plugin.settings.bgUrl = value.trim();
                    await this.plugin.saveSettings();
                    this.refreshActiveViews();
                }));

        new Setting(containerEl)
            .setName("背景不透明度 (透明化控制)")
            .setDesc("值越小越透明，可避免背景图干扰文字识别")
            .addSlider(slider => slider
                .setLimits(0.05, 1, 0.05)
                .setValue(this.plugin.settings.bgOpacity ?? 0.3)
                .setDynamicTooltip()
                .onChange(async (value) => {
                    this.plugin.settings.bgOpacity = value;
                    await this.plugin.saveSettings();
                    this.refreshActiveViews();
                }));

        new Setting(containerEl)
            .setName("背景模糊度 (毛玻璃参数)")
            .setDesc("单位为像素 (px)。数值越大越模糊，烘托朦胧氛围感")
            .addSlider(slider => slider
                .setLimits(0, 30, 1)
                .setValue(this.plugin.settings.bgBlur ?? 0)
                .setDynamicTooltip()
                .onChange(async (value) => {
                    this.plugin.settings.bgBlur = value;
                    await this.plugin.saveSettings();
                    this.refreshActiveViews();
                }));
    }

    refreshActiveViews() {
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT_NOTE);
        for (let leaf of leaves) {
            if (leaf.view instanceof ChatNoteView) {
                leaf.view.applyBackgroundSettings();
                leaf.view.currentLimit = this.plugin.settings.pageSize || 30;
                leaf.view.hasMoreHistory = true;
                leaf.view.refreshMessages(true);
            }
        }
    }
}

class ChatNotePlugin extends Plugin {
    async onload() {
        await this.loadSettings();
        this.addSettingTab(new ChatNoteSettingTab(this.app, this));
        this.registerView(VIEW_TYPE_CHAT_NOTE, (leaf) => new ChatNoteView(leaf, this));
        this.addRibbonIcon("message-square", "打开随记聊天", () => this.activateView());
        this.addCommand({
            id: "open-chat-note",
            name: "打开随记聊天窗口",
            callback: () => this.activateView(),
        });
        
        this.app.workspace.onLayoutReady(() => {
            if (this.settings.autoOpen ?? true) {
                setTimeout(() => this.activateView(), 300);
            }
        });
    }

    async activateView() {
        const { workspace } = this.app;
        let leaf = workspace.getLeavesOfType(VIEW_TYPE_CHAT_NOTE)[0];
        if (!leaf) {
            leaf = workspace.getLeaf('tab');
            await leaf.setViewState({ type: VIEW_TYPE_CHAT_NOTE, active: true });
        }
        workspace.revealLeaf(leaf);
        setTimeout(() => {
            const view = leaf.view;
            if (view && view.messageContainer) view.messageContainer.scrollTop = view.messageContainer.scrollHeight;
        }, 100);
    }

    async loadSettings() { 
        this.settings = Object.assign({}, { 
            avatarUrl: "👤",
            autoOpen: true,
            bgUrl: "",
            bgOpacity: 0.3,
            bgBlur: 0,
            pageSize: 30
        }, await this.loadData()); 
    }
    async saveSettings() { await this.saveData(this.settings); }
}

module.exports = ChatNotePlugin;