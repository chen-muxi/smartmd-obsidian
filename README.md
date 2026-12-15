# SmartMD

<img src="assets/smartmd-logo.png" alt="SmartMD MD logo" width="64" height="64">

SmartMD is an Obsidian plugin for publishing Markdown, syncing notes, and reviewing AI edits before applying them. The interface defaults to English. Open Settings → SmartMD → Home → Language to switch to Simplified Chinese. The choice is saved locally on this device. This release requires Obsidian 1.15.1 or later.

**Official website:** [English](https://md.smartkeep.me/) · [简体中文](https://md.smartkeep.cn/)

## Getting started

- **AI editing.** In SmartMD settings, configure an OpenAI-compatible endpoint and model. Right-click a note or selection to open AI editing. Review suggestions before applying them. On Windows and Android, select one of your messages to see when it was sent and to copy it or undo the changes it applied. You can undo after restarting Obsidian for up to 72 hours. Later edits are preserved when they can be separated from the changes being undone. On Windows, you can also ask AI Editing in chat to move or rename notes and update links. Review the plan, then reply to apply it.
- **Cloud Connect (SmartKeep).** In SmartMD settings, open Cloud Connect. Select **Sign in to SmartKeep** and authorize a new or existing library. English opens the international site and Simplified Chinese opens the China site. Changing the interface language keeps an existing library on its original site. For an existing library start with an empty vault. Review the files before enabling sync. The free 200 MiB allowance covers notes and compressed still images (JPEG, PNG and WebP). Only the compressed copy is available on other devices. Back up your originals separately. Videos, animations, PDFs and other attachments stay local. External image links are left as links. Edits and deletions sync both ways. New notes are private unless they are in a shared folder. To publish, right-click a note or folder, choose Publish to SmartKeep, and confirm the audience. Removing a link leaves the synced original private unless another share still grants access.
- **Sync status.** With SmartKeep connected, click the status bar to see the last full sync and any items that need attention. Review changes before resuming a paused vault. The previous sync time stays visible while the plugin checks for changes after restart.
- **Publish & share.** Use this on its own or with OneDrive. Sign in under Publish & share, then publish a note, a folder or the entire vault. An account can have up to three spaces across all vaults on the same site. Continuous publishing also publishes new Markdown files in the selected folder or vault. Links, subscriptions and feedback stay on the original service. Connecting SmartKeep pauses traditional publishing updates. After disconnecting, review each space before resuming.
- **Device sync (OneDrive on Windows and Android).** Sign in to a Microsoft account on each device. If the browser does not open, select **Copy verification link** and paste the link into your browser. Copy the device code separately. Sync the files in your vault, including notes, images, PDFs and other attachments subject to your exclusions and the file size limit. On Android, open the vault you already use, select the OneDrive vault from the other device, and confirm the first sync preview. Keep one sync tool in charge of a local vault. For files edited on both sides, SmartMD keeps the most recently modified version at the original path. OneDrive wins when modification times match. After the first sync, SmartMD automatically syncs verified deletions. Files removed from Windows go to the system Recycle Bin. Files removed from Android are deleted directly. Cloud deletions use the OneDrive recycle bin. If one side edited a file while the other deleted it, SmartMD keeps the edited version. Windows also provides the advanced first-connection options.
- **External folder sync (Windows).** Choose a folder and review the proposed scope before allowing synchronization.

## Accounts, network access, and files

- **SmartKeep sync** uses the site for your connected library (smartkeep.cn or smartkeep.me), its account service, and signed storage links. Enabling sync sends supported files, folder structure and changes to your account. Public URLs stay in Markdown. The preview lists skipped files. Device credentials use Obsidian secret storage. Connecting pauses OneDrive and traditional automatic publishing for this vault. Previously approved spaces require fresh confirmation after disconnecting. Disconnecting keeps your local files and existing links. Avoid other sync tools on the same vault.

- **Publish & share** requires a SmartKeep account. New sign-ins use the China site for Simplified Chinese (account.smartkeep.cn and md.smartkeep.cn) and the international site for English (account.smartkeep.me and md.smartkeep.me). An active session stays on its original site until sign-out.
- **OneDrive sync** requires a Microsoft account. SmartMD uses login.microsoftonline.com for authentication, and Microsoft Graph (graph.microsoft.com) and Microsoft-provided transfer URLs to read and write eligible vault files and sync metadata in the configured OneDrive app folder. Enable sync only for a vault you intend to connect.
- **AI editing** sends your instructions, relevant conversation history, and selected text or note contents to the model endpoint you configure. If you turn on web search, the configured provider receives a request to perform web search. For Windows organization requests, SmartMD sends up to 2,500 characters per selected Markdown note, file paths, first headings, tags, aliases, link relationships, and candidate folder and related note paths to the configured endpoint. Candidate paths can include locations outside the selected folder. Explicitly excluded folders are skipped. SmartMD maintains per-vault recovery records and affected note snapshots on this device under the Windows local application data folder (SmartMD-Organize), outside the vault. The provider's terms and pricing apply. Model access can incur charges, and you can use the plugin's other features without configuring an AI provider. AI conversation history and drafts are saved in Obsidian local storage on this device and scoped to the current vault. For single-note undo, SmartMD saves the affected note text and edit details to the local Obsidian app profile outside the vault using IndexedDB. Undo backups are local to this device. Completed backups expire after 72 hours and are cleaned up while SmartMD runs. HTTP sends the request and any configured key without encryption. Use HTTPS for services outside your device.
- **Windows folder sync** reads and writes Markdown in the external folder you choose so it can synchronize changes between that folder and the Obsidian vault. On Windows, the OneDrive setup also inspects local paths to verify the vault location before syncing.
- A SmartKeep or Microsoft account is needed only for the corresponding feature.

## Build

Use Node.js 20 or later with the checked-in npm lockfile.

    npm ci
    npm run build

The build produces main.js. The release also contains manifest.json and styles.css.

## License

SmartMD is licensed under [MIT](LICENSE). It includes [Marked](licenses/marked.txt), uses the Obsidian API, and is an independent project. Obsidian is a trademark of Dynalist Inc. Microsoft and OneDrive are trademarks of Microsoft Corporation.
