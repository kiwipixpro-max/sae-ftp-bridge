import express, { type Request, type Response } from 'express';
import cors from 'cors';
import * as ftp from 'basic-ftp';
import { Client } from 'basic-ftp';
import { Readable, Writable } from 'stream';
import multer from 'multer';
import contactsScannerRouter from './routes/contactsScanner.js';
import safeguardRouter, { runSaeSafeguardCheck } from './routes/safeguard.js';

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use('/api/contacts-scanner', contactsScannerRouter);
app.use('/api/safeguard', safeguardRouter);

// Configure multer for memory storage with a 15 MB cap
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
});

const BLOCKED_UPLOAD_EXTENSIONS = new Set([
    '.exe', '.dll', '.bat', '.cmd', '.msi', '.scr', '.pif', '.com',
    '.vbs', '.vbe', '.hta', '.wsf', '.ps1', '.jar', '.elf',
]);

const TEXT_UPLOAD_EXTENSIONS = new Set([
    '.html', '.htm', '.svg', '.txt', '.md', '.css', '.js', '.mjs', '.cjs',
    '.ts', '.json', '.xml', '.csv', '.php', '.phtml', '.php3', '.php4',
    '.php5', '.php7', '.phar', '.pht', '.asp', '.aspx', '.jsp', '.cgi',
    '.pl', '.py', '.rb', '.sh',
]);

const SERVER_SCRIPT_EXTENSIONS = new Set([
    '.php', '.phtml', '.php3', '.php4', '.php5', '.php7', '.phar', '.pht',
    '.asp', '.aspx', '.jsp', '.cgi', '.pl', '.py', '.sh',
]);

const IMAGE_MIME_BY_EXT: Record<string, 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
};

function hasPathTraversal(target: string): boolean {
    const norm = target.replace(/\\/g, '/');
    return norm.includes('\0') || /(^|\/)\.\.(\/|$)/.test(norm);
}

function getFileExtension(name: string): string {
    const clean = name.split(/[?#]/)[0] ?? '';
    const idx = clean.lastIndexOf('.');
    return idx === -1 ? '' : clean.slice(idx).toLowerCase();
}

function buildHtmlModerationText(rawHtml: string, stripSvg = true): string {
    const scripts: string[] = [];
    let bodyText = rawHtml.replace(/<script\b[^>]*>([\s\S]*?)<\/script>/gi, (_m, body) => {
        const cleaned = String(body || '').trim();
        if (cleaned) scripts.push(cleaned);
        return ' ';
    });
    bodyText = bodyText
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
    if (stripSvg) {
        bodyText = bodyText.replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ');
    }
    const visible = bodyText
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();
    const scriptBlock = scripts.join('\n').slice(0, 600);
    if (!scriptBlock) return visible.slice(0, 2000);
    return `${visible.slice(0, 1350)}\n[INLINE_SCRIPT]\n${scriptBlock}`.trim();
}

function detectMaliciousUpload(fileName: string, mimeType: string, buf: Buffer): string | null {
    const ext = getFileExtension(fileName);
    if (BLOCKED_UPLOAD_EXTENSIONS.has(ext)) {
        return `Executable or script file type (${ext}) is not allowed for web uploads.`;
    }
    const lowerMime = (mimeType || '').toLowerCase();
    const isSvg = ext === '.svg' || lowerMime.includes('svg');
    const sample = buf.subarray(0, 250_000).toString('utf8');

    if (isSvg) {
        if (
            /<script\b/i.test(sample) ||
            /\bon[a-z]+\s*=/i.test(sample) ||
            /javascript\s*:/i.test(sample) ||
            /<foreignObject\b/i.test(sample) ||
            /xlink:href\s*=\s*["']?\s*data:text\/html/i.test(sample)
        ) {
            return 'SVG file contains active script or event handler markup and was blocked.';
        }
    }

    const looksLikePhp = /<\?(?:php|=)/i.test(sample);
    if (SERVER_SCRIPT_EXTENSIONS.has(ext) || looksLikePhp) {
        const webshellPatterns = [
            /\beval\s*\(\s*(?:base64_decode|gzinflate|gzuncompress|str_rot13|hex2bin|\$_(?:GET|POST|REQUEST|COOKIE))/i,
            /\b(?:system|shell_exec|passthru|exec|proc_open|popen|pcntl_exec)\s*\(\s*\$_(?:GET|POST|REQUEST|COOKIE)/i,
            /\bassert\s*\(\s*\$_(?:GET|POST|REQUEST|COOKIE)/i,
            /\bpreg_replace\s*\(\s*["'][^"']*\/e["']/i,
            /\/dev\/tcp\//i,
            /\bnc\s+-e\s+\/bin\/(?:ba)?sh/i,
        ];
        if (webshellPatterns.some((re) => re.test(sample))) {
            return 'File contains high-risk server-side execution or webshell patterns and was blocked.';
        }
    }
    return null;
}

app.post('/api/deploy', async (req: Request, res: Response) => {
    const { host, user, password, htmlString, targetFolder = 'public_html', fileName } = req.body || {};

    if (!host || !user || !password || typeof htmlString !== 'string' || !htmlString.trim()) {
        return res.status(400).json({ success: false, error: 'Missing required FTP parameters or HTML content.' });
    }
    const rawTarget = String(targetFolder || '/').trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    const cleanTargetFolder = rawTarget.length > 1 ? rawTarget.replace(/\/+$/, '') : (rawTarget || '/');
    if (hasPathTraversal(cleanTargetFolder)) {
        return res.status(400).json({ success: false, error: 'Invalid target folder path.' });
    }
    const rawDeployName = typeof fileName === 'string' && fileName.trim() ? fileName.trim() : 'index.html';
    if (hasPathTraversal(rawDeployName) || /[\\/]/.test(rawDeployName)) {
        return res.status(400).json({ success: false, error: 'Invalid deploy file name.' });
    }
    const deployExt = getFileExtension(rawDeployName);
    if (deployExt !== '.html' && deployExt !== '.htm') {
        return res.status(400).json({ success: false, error: 'Only .html or .htm files can be deployed here.' });
    }
    const htmlBuf = Buffer.from(htmlString, 'utf8');
    if (htmlBuf.length > 10 * 1024 * 1024) {
        return res.status(413).json({ success: false, error: 'HTML content exceeds the 10 MB deploy limit.' });
    }
    const deployThreat = detectMaliciousUpload(rawDeployName, 'text/html', htmlBuf);
    if (deployThreat) {
        return res.status(403).json({ success: false, code: 'unsafe_file', error: deployThreat });
    }

    try {
        const safety = await runSaeSafeguardCheck({
            req,
            text: `${rawDeployName}\n${htmlString}`,
            aiText: `${rawDeployName}\n${buildHtmlModerationText(htmlString, true)}`,
            sourceModule: 'Server:Deploy',
            channel: 'ftp_deploy',
        });
        if (!safety.allowed) {
            return res.status(safety.status).json({
                success: false,
                code: safety.code,
                error: safety.reason,
            });
        }
    } catch (err) {
        console.error('[Safeguard] Deploy check error:', err);
        return res.status(500).json({ success: false, error: 'Safety verification service unavailable.' });
    }

    const client = new Client();
    client.ftp.verbose = false;

    try {
        await client.access({
            host,
            user,
            password,
            secure: false
        });

        if (cleanTargetFolder === '/') {
            await client.cd('/');
        } else {
            await client.ensureDir(cleanTargetFolder);
        }

        const stream = Readable.from(htmlBuf);
        await client.uploadFrom(stream, rawDeployName);

        res.status(200).json({
            success: true,
            fileName: rawDeployName,
            targetFolder: cleanTargetFolder,
            message: `Website successfully deployed as ${rawDeployName}!`,
        });
    } catch (error) {
        console.error('FTP Deployment Error:', error);
        res.status(500).json({ success: false, error: (error as Error).message });
    } finally {
        client.close();
    }
});

app.post('/api/generate', async (req: Request, res: Response) => {
    try {
        const { prompt, currentHtml, pageTitle, slogan } = req.body || {};
        if (typeof prompt !== 'string' || !prompt.trim()) {
            return res.status(400).json({ success: false, error: 'Missing prompt.' });
        }

        const safeHtml = typeof currentHtml === 'string' ? currentHtml : '';
        const modParts = [
            typeof pageTitle === 'string' ? pageTitle.trim() : '',
            typeof slogan === 'string' ? slogan.trim() : '',
            prompt.trim(),
        ];
        const safety = await runSaeSafeguardCheck({
            req,
            text: [...modParts, safeHtml].filter(Boolean).join('\n\n'),
            aiText: [...modParts, safeHtml ? buildHtmlModerationText(safeHtml, true) : '']
                .filter(Boolean)
                .join('\n\n'),
            sourceModule: 'Server:Generate',
            channel: 'ai_generate',
        });
        if (!safety.allowed) {
            return res.status(safety.status).json({
                success: false,
                code: safety.code,
                error: safety.reason,
            });
        }

        const apiKey = process.env.OPENROUTER_API_KEY;

        if (!apiKey) {
            return res.status(500).json({ success: false, error: 'OPENROUTER_API_KEY is missing' });
        }

        const fullPrompt = `${prompt}\n\nCURRENT HTML TO MODIFY:\n${safeHtml}`;

        const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model: "openai/gpt-4o", 
                messages: [
                    { role: "user", content: fullPrompt } 
                ]
            })
        });

        const data = await response.json();
        
        if (data.error) throw new Error(data.error.message);

        return res.json({ 
            success: true, 
            html: data.choices[0].message.content 
        });

    } catch (error: any) {
        console.error('AI Generation Error:', error);
        return res.status(500).json({ success: false, error: error.message });
    }
});

// 1. LIST DIRECTORY CONTENTS (WITH RECURSIVE SEARCH SUPPORT)
app.post('/api/ftp/list', async (req: Request, res: Response) => {
    const { host, user, password, path = '/', search } = req.body;
    const client = new ftp.Client();

    try {
        await client.access({ host, user, password, secure: false });

        // 1A. IF SEARCH QUERY EXISTS: Perform a bounded recursive search
        if (search && search.trim() !== '') {
            const query = search.trim().toLowerCase();
            const results: any[] = [];
            const maxDepth = 4; // Safe depth to prevent FTP timeouts
            let folderCount = 0;

            async function crawl(currentDir: string, depth: number) {
                // Stop if we hit depth limits or traverse too many folders
                if (depth > maxDepth || folderCount > 150) return;
                
                try {
                    const list = await client.list(currentDir);
                    folderCount++;
                    
                    for (const item of list) {
                        if (item.name === '.' || item.name === '..') continue;

                        const itemPath = `${currentDir === '/' ? '' : currentDir}/${item.name}`;
                        const isFolder = item.type === 2; // 2 corresponds to directory in basic-ftp

                        // Check if file/folder matches the search query
                        if (item.name.toLowerCase().includes(query)) {
                            results.push({
                                id: itemPath,
                                name: item.name,
                                isFolder: isFolder,
                                size: item.size,
                                modifiedTime: item.modifiedAt
                            });
                        }

                        // Recurse into subfolders
                        if (isFolder) {
                            await crawl(itemPath, depth + 1);
                        }
                    }
                } catch (err: any) {
                    // Log the error but safely continue crawling other folders
                    console.warn(`[FTP Search] Skipped ${currentDir}:`, err.message);
                }
            }

            await crawl(path, 0);
            return res.json({ success: true, files: results });
        } 
        
        // 1B. DEFAULT: Normal Directory Listing (No Search)
        else {
            const list = await client.list(path);
            const formattedList = list.map(item => ({
                id: `${path === '/' ? '' : path}/${item.name}`,
                name: item.name,
                isFolder: item.type === 2, 
                size: item.size,
                modifiedTime: item.modifiedAt
            }));
            return res.json({ success: true, files: formattedList });
        }
    } catch (err: any) {
        console.error("FTP List Error:", err.message);
        return res.status(500).json({ success: false, error: err.message });
    } finally {
        if (!client.closed) {
            client.close();
        }
    }
});

// 2. READ A FILE
app.post('/api/ftp/read', async (req: any, res: any) => {
    const { host, user, password, filePath } = req.body;
    const client = new ftp.Client();
    try {
        await client.access({ host, user, password, secure: false });
        const stream = new Writable();
        let fileContent = '';
        stream._write = function (chunk: any, encoding: any, done: any) {
            fileContent += chunk.toString();
            done();
        };
        await client.downloadTo(stream, filePath);
        res.json({ success: true, content: fileContent });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    } finally {
        client.close();
    }
});

// 3. CREATE A NEW FOLDER
app.post('/api/ftp/mkdir', async (req: any, res: any) => {
    const { host, user, password, folderPath, path, dirPath } = req.body;
    // Catch whatever path property the frontend passes
    const finalPath = folderPath || path || dirPath;
    
    if (!finalPath) return res.status(400).json({ success: false, error: "Target path required" });

    const client = new ftp.Client();
    try {
        await client.access({ host, user, password, secure: false });
        await client.ensureDir(finalPath);
        res.json({ success: true });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    } finally {
        client.close();
    }
});

// 4. DELETE A FILE OR FOLDER (CRASH PROOFED)
app.post('/api/ftp/delete', async (req: any, res: any) => {
    // Catch every possible path variant the frontend might send
    const { host, user, password, targetPath, path, filePath, dirPath, folderPath, isFolder } = req.body;
    const finalPath = targetPath || path || filePath || dirPath || folderPath;

    if (!finalPath) {
        return res.status(400).json({ success: false, error: "Target path is required" });
    }

    const client = new ftp.Client();
    try {
        await client.access({ host, user, password, secure: false });
        if (isFolder) {
            await client.removeDir(finalPath);
        } else {
            await client.remove(finalPath);
        }
        res.json({ success: true });
    } catch (err: any) {
        console.error("FTP Delete Error:", err.message);
        res.status(500).json({ success: false, error: err.message });
    } finally {
        client.close();
    }
});

// 5. FTP FILE UPLOAD (BINARY SAFE via MULTER)
// Injecting upload.single('file') middleware to process FormData natively
app.post(
    '/api/ftp/upload',
    (req: any, res: any, next: any) => {
        upload.single('file')(req, res, (err: any) => {
            if (err) {
                const isSize = err?.code === 'LIMIT_FILE_SIZE';
                return res.status(isSize ? 413 : 400).json({
                    success: false,
                    error: isSize
                        ? 'File exceeds the 15 MB upload limit.'
                        : err?.message || 'Upload parsing error.',
                });
            }
            next();
        });
    },
    async (req: any, res: any) => {
    // Extract credentials and paths from the FormData body
    const { host, user, password, filePath, targetPath, path } = req.body || {};
    const finalPath = filePath || targetPath || path;

    if (!host || !user || !password || !req.file || !finalPath) {
        return res.status(400).json({ success: false, error: 'Missing required FTP credentials, path, or file data.' });
    }
    if (hasPathTraversal(String(finalPath))) {
        return res.status(400).json({ success: false, error: 'Invalid upload path.' });
    }

    const uploadName = String(req.file.originalname || finalPath);
    const uploadMime = String(req.file.mimetype || '');
    const fileBuf: Buffer = req.file.buffer;
    const threatReason =
        detectMaliciousUpload(uploadName, uploadMime, fileBuf) ||
        detectMaliciousUpload(String(finalPath), uploadMime, fileBuf);
    if (threatReason) {
        return res.status(403).json({ success: false, code: 'unsafe_file', error: threatReason });
    }

    try {
        const ext = getFileExtension(uploadName) || getFileExtension(String(finalPath));
        const lowerMime = uploadMime.toLowerCase();
        const isSvg = ext === '.svg' || lowerMime.includes('svg');
        const imageMime = !isSvg
            ? IMAGE_MIME_BY_EXT[ext] ||
              (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(lowerMime)
                  ? (lowerMime as 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif')
                  : null)
            : null;

        let modText = uploadName;
        let modAiText: string | undefined;
        let modImages: Array<{ mimeType: string; data: string }> | undefined;

        if (imageMime) {
            if (fileBuf.length <= 3_300_000) {
                modImages = [{ mimeType: imageMime, data: fileBuf.toString('base64') }];
            } else {
                console.warn('[Safeguard] FTP image exceeds moderation limit; checking filename only:', {
                    fileName: uploadName,
                    bytes: fileBuf.length,
                });
            }
        } else if (
            isSvg ||
            TEXT_UPLOAD_EXTENSIONS.has(ext) ||
            lowerMime.startsWith('text/') ||
            /json|javascript|xml|svg/.test(lowerMime)
        ) {
            const sampleText = fileBuf.subarray(0, 250_000).toString('utf8');
            const cleanAi =
                ext === '.html' || ext === '.htm'
                    ? buildHtmlModerationText(sampleText, true)
                    : isSvg
                    ? buildHtmlModerationText(sampleText, false)
                    : sampleText.slice(0, 2000);
            modText = `${uploadName}\n${sampleText}`;
            modAiText = `${uploadName}\n${cleanAi}`;
        }

        const safety = await runSaeSafeguardCheck({
            req,
            text: modText,
            ...(modAiText !== undefined ? { aiText: modAiText } : {}),
            rawImages: modImages,
            sourceModule: 'Server:FtpUpload',
            channel: 'ftp_upload',
        });
        if (!safety.allowed) {
            return res.status(safety.status).json({
                success: false,
                code: safety.code,
                error: safety.reason,
            });
        }
    } catch (err) {
        console.error('[Safeguard] FTP upload check error:', err);
        return res.status(500).json({ success: false, error: 'Safety verification service unavailable.' });
    }

    const client = new ftp.Client();

    try {
        // Create a readable stream directly from Multer's memory buffer
        const stream = Readable.from(req.file.buffer);

        // Connect to FTP
        await client.access({
            host: host,
            user: user,
            password: password,
            secure: false 
        });

        // Isolate the directory path to ensure it exists before uploading
        const dirPath = finalPath.substring(0, finalPath.lastIndexOf('/')) || '/';
        await client.ensureDir(dirPath);
        
        // Upload the binary stream directly to the target file path
        await client.uploadFrom(stream, finalPath);
        client.close();

        // Construct public URL
        const baseUrl = host.toLowerCase().startsWith('ftp.') ? host.substring(4) : host;
        const publicUrl = `https://${baseUrl}${finalPath}`;

        return res.json({ success: true, publicUrl: publicUrl });

    } catch (error: any) {
        console.error('FTP Upload Error:', error);
        if (!client.closed) {
            client.close();
        }
        return res.status(500).json({ success: false, error: error.message || 'Failed to upload to FTP server.' });
    }
});

// Add this back to server.ts in sae-ftp-bridge
app.post('/api/ftp/rename', async (req: any, res: any) => {
    const { host, user, password, oldPath, newPath } = req.body;
    const client = new ftp.Client();
    try {
        await client.access({ host, user, password, secure: false });
        await client.rename(oldPath, newPath);
        res.json({ success: true });
    } catch (err: any) {
        res.status(500).json({ success: false, error: err.message });
    } finally {
        client.close();
    }
});

// 6. FTP TEXT WRITE (SAFEGUARDED)
app.post('/api/ftp/write', async (req: Request, res: Response) => {
    const { host, user, password, filePath, targetPath, path, content } = req.body || {};
    const finalPath = filePath || targetPath || path;

    if (!host || !user || !password || typeof finalPath !== 'string' || typeof content !== 'string') {
        return res.status(400).json({
            success: false,
            error: 'Missing required FTP credentials, target path, or text content.',
        });
    }

    const normPath = finalPath.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
    if (!normPath || hasPathTraversal(normPath) || normPath.endsWith('/')) {
        return res.status(400).json({ success: false, error: 'Invalid target file path.' });
    }
    const lastSlash = normPath.lastIndexOf('/');
    const dirPath = lastSlash > 0 ? normPath.substring(0, lastSlash) : '/';
    const fileName = lastSlash >= 0 ? normPath.slice(lastSlash + 1) : normPath;
    if (!fileName || fileName === '.' || fileName === '..') {
        return res.status(400).json({ success: false, error: 'Missing target file name.' });
    }

    const fileBuf = Buffer.from(content, 'utf8');
    if (fileBuf.length > 10 * 1024 * 1024) {
        return res.status(413).json({ success: false, error: 'Content exceeds the 10 MB write limit.' });
    }

    const threatReason =
        detectMaliciousUpload(fileName, '', fileBuf) ||
        detectMaliciousUpload(normPath, '', fileBuf);
    if (threatReason) {
        return res.status(403).json({ success: false, code: 'unsafe_file', error: threatReason });
    }

    try {
        const ext = getFileExtension(fileName) || getFileExtension(normPath);
        const isSvg = ext === '.svg';
        const sampleText = fileBuf.subarray(0, 250_000).toString('utf8');
        const cleanAi =
            ext === '.html' || ext === '.htm'
                ? buildHtmlModerationText(sampleText, true)
                : isSvg
                ? buildHtmlModerationText(sampleText, false)
                : sampleText.slice(0, 2000);

        const safety = await runSaeSafeguardCheck({
            req,
            text: `${fileName}\n${sampleText}`,
            aiText: `${fileName}\n${cleanAi}`,
            sourceModule: 'Server:FtpWrite',
            channel: 'ftp_write',
        });
        if (!safety.allowed) {
            return res.status(safety.status).json({
                success: false,
                code: safety.code,
                error: safety.reason,
            });
        }
    } catch (err) {
        console.error('[Safeguard] FTP write check error:', err);
        return res.status(500).json({ success: false, error: 'Safety verification service unavailable.' });
    }

    const client = new ftp.Client();
    client.ftp.verbose = false;

    try {
        await client.access({
            host: String(host),
            user: String(user),
            password: String(password),
            secure: false,
        });

        if (dirPath === '/') {
            await client.cd('/');
        } else {
            await client.ensureDir(dirPath);
        }

        const stream = Readable.from(fileBuf);
        await client.uploadFrom(stream, fileName);

        const hostStr = String(host);
        const baseUrl = hostStr.toLowerCase().startsWith('ftp.') ? hostStr.substring(4) : hostStr;
        const publicUrl = `https://${baseUrl}${normPath.startsWith('/') ? normPath : '/' + normPath}`;
        return res.json({ success: true, publicUrl });
    } catch (error: any) {
        console.error('FTP Write Error:', error);
        return res.status(500).json({
            success: false,
            error: error?.message || 'Failed to write file to FTP server.',
        });
    } finally {
        client.close();
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`SAE FTP bridge listening on port ${PORT}`);
});