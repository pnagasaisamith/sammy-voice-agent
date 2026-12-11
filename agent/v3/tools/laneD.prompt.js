// Lane D prompt text, kept in its own dependency-free file so prompt.js only needs one import + one line.
// NO backticks in here: prompt text is spliced into template-literal code elsewhere (see handover trap list).
// The prompt is near its size limit (tests/prompt.test.mjs: hard requests < 5,200 tokens), so every word here is paid for.
export const DESKTOP_ROUTING = `
- Web page -> browser tools; app window -> computer_*; PC setting, clipboard, apps, battery, disk -> system_control; text, data or creation -> files and documents. Settings pages: system_control settings_open. Night light and the default sound device cannot be scripted: settings_open nightlight / sound, then computer_read_window and computer_click.
- Any native app (Settings toggles, Explorer, Calculator, WhatsApp...): app_ui windows, then tree, then click/type by automationId or exact name, then read to check.`;
