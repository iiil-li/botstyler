#!/usr/bin/env node
/**
 * Botstyler v1 - Automated styling for etherpad documents
 * 
 * Usage:
 *   node botstyler.js [options] [--padIDs pad1 pad2 ...]
 *   
 * Options:
 *   --force         Process all pads (not just autoposted ones)
 *   --redo          Ignore processed pads log and reprocess everything
 *   --start-from STRING  Start processing from exact pad 'STRING' (preserves API order)
 *   --by-recent     Process pads by most recent edit time
 *   --verbose       Show detailed output (default is concise)
 *   --random        Process pads in random order (good for multiple instances)
 *   --headful       Run with visible browser window
 *   --trial-limit N Limit processing to N pads for testing
 *   --padIDs ...    Process only specified pad IDs
 *   --help, -h      Show this help message
 *
 * By default, botstyler resumes from where it left off using botstyler_processed.json
 */

const axios = require('axios');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'https://compressions.cc';
const APIKEY = process.env.ETHERAPI;

const sleep = ms => new Promise(r => setTimeout(r, ms));

const STOPWORDS = require('./stopwords');

// Processed pads log functionality - permanent repo tracking
const PROCESSED_LOG_FILE = 'botstyler_processed.json';
const LOCK_FILE = PROCESSED_LOG_FILE + '.lock';

function acquireFileLock() {
	// Simple file-based locking with retry
	const maxRetries = 50;
	const retryDelay = 100; // ms

	for (let attempt = 0; attempt < maxRetries; attempt++) {
		try {
			// Try to create lock file exclusively (fails if exists)
			fs.writeFileSync(LOCK_FILE, process.pid.toString(), { flag: 'wx' });
			return true; // Successfully acquired lock
		} catch (e) {
			if (e.code === 'EEXIST') {
				// Lock file exists, check if process is still running
				try {
					const lockPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8'));
					try {
						process.kill(lockPid, 0); // Check if process exists (doesn't actually kill)
					} catch (killErr) {
						// Process doesn't exist, remove stale lock
						if (killErr.code === 'ESRCH') {
							fs.unlinkSync(LOCK_FILE);
							continue; // Try again
						}
					}
				} catch (readErr) {
					// Can't read lock file, assume it's stale
					try { fs.unlinkSync(LOCK_FILE); } catch { }
					continue;
				}

				// Wait and retry
				require('child_process').execSync(`sleep ${retryDelay / 1000}`);
			} else {
				throw e; // Some other error
			}
		}
	}
	throw new Error('Failed to acquire file lock after ' + maxRetries + ' attempts');
}

function releaseFileLock() {
	try {
		fs.unlinkSync(LOCK_FILE);
	} catch (e) {
		// Lock file might already be gone, that's okay
	}
}

function loadProcessedPads() {
	try {
		if (fs.existsSync(PROCESSED_LOG_FILE)) {
			const data = JSON.parse(fs.readFileSync(PROCESSED_LOG_FILE, 'utf8'));
			return {
				processed: new Set(data.processed || []),
				in_progress: new Set(data.in_progress || [])
			};
		}
	} catch (e) {
		console.warn('Failed to load processed pads log:', e.message);
	}
	return { processed: new Set(), in_progress: new Set() };
}

function saveProcessedPads(processed, in_progress) {
	try {
		acquireFileLock();
		
		const data = {
			processed: Array.from(processed),
			in_progress: Array.from(in_progress),
			updated: new Date().toISOString()
		};
		
		fs.writeFileSync(PROCESSED_LOG_FILE, JSON.stringify(data, null, 2));
	} catch (e) {
		console.warn('Failed to save processed pads log:', e.message);
	} finally {
		releaseFileLock();
	}
}

// Parse command line arguments
const args = process.argv.slice(2);
function has(flag) { return args.includes(flag); }
function val(flag) { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null; }

const flags = new Set(args.filter(arg => arg.startsWith('--')));
const VERBOSE = flags.has('--verbose');
const FORCE = flags.has('--force');
const BY_RECENT = flags.has('--by-recent');
const START_FROM = val('--start-from');
const RANDOM = flags.has('--random');
const HEADFUL = flags.has('--headful');
const REDO = flags.has('--redo');
const HELP = flags.has('--help') || flags.has('-h');
const TRIAL = val('--trial-limit') ? parseInt(val('--trial-limit')) : null;
const PAD_IDS = (() => {
	const i = args.indexOf('--padIDs');
	return i >= 0 ? args.slice(i + 1).filter(v => !v.startsWith('--')) : null;
})();

// API helpers
async function ep(fn, params = {}) {
	const { data } = await axios.get(`${BASE}/api/1.3.0/${fn}`,
		{ params: { apikey: APIKEY, ...params }, timeout: 30000 });
	if (data.code !== 0) throw new Error(`${fn} failed`);
	return data.data;
}

async function padUniverse() {
	const pads = (await ep('listAllPads')).padIDs;
	// Filter out 'about' AND stopwords
	return pads.filter(p => p !== 'about' && !STOPWORDS.has(p.toLowerCase()));
}

async function autoposted(pads) {
	const out = [];
	for (const pad of pads) {
		const authors = (await ep('listAuthorsOfPad', { padID: pad })).authorIDs;
		if (!authors || authors.length === 0) out.push(pad);
	}
	return out;
}

async function getEditorFrame(page, timeout = 30000) {
	const start = Date.now();
	while (Date.now() - start < timeout) {
		for (const frame of page.frames()) {
			if (frame.name() === 'ace_outer') {
				const innerFrame = frame.childFrames().find(f => f.name() === 'ace_inner');
				if (innerFrame) return innerFrame;
			}
		}
		await sleep(100);
	}
	throw new Error('Could not find editor frame within timeout');
}

// Main styling function - increases text size of pad title occurrences
async function stylePad(page, padId, padTitle) {
	if (VERBOSE) console.log(`Styling pad: ${padId} (title: ${padTitle})`);
	
	await page.goto(`${BASE}/p/${padId}`, { waitUntil: 'networkidle0', timeout: 60000 });
	await sleep(2000);

	// Get the editor frame
	const editorFrame = await getEditorFrame(page);
	
	// Look for occurrences of the pad title in the document
	const titleOccurrences = await editorFrame.evaluate((title) => {
		const root = document.querySelector('#innerdocbody');
		if (!root) return [];
		
		const text = root.textContent || '';
		const occurrences = [];
		
		// Case-insensitive search for the title
		const regex = new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
		let match;
		while ((match = regex.exec(text)) !== null) {
			occurrences.push({
				index: match.index,
				text: match[0],
				length: match[0].length
			});
		}
		
		return occurrences;
	}, padTitle);

	if (VERBOSE) console.log(`  Found ${titleOccurrences.length} occurrences of "${padTitle}"`);
	
	let styled = 0;
	
	// Style each occurrence using UI simulation (but only once per occurrence)
	for (let i = 0; i < titleOccurrences.length; i++) {
		const occurrence = titleOccurrences[i];
		try {
			if (VERBOSE) console.log(`  Styling occurrence ${i + 1}/${titleOccurrences.length}: "${occurrence.text}"`);
			
			// Select the text using position-aware selection
			const found = await editorFrame.evaluate((occText, targetIndex) => {
				const root = document.querySelector('#innerdocbody');
				if (!root) return false;
				
				// Find text node containing our target
				const walker = document.createTreeWalker(
					root, 
					NodeFilter.SHOW_TEXT, 
					null
				);
				
				let globalIndex = 0; // Track position in entire document
				let foundIndex = 0;  // Track which occurrence we've found
				
				let node;
				while (node = walker.nextNode()) {
					if (node.nodeValue) {
						const text = node.nodeValue;
						const lowerText = text.toLowerCase();
						const lowerTarget = occText.toLowerCase();
						
						let pos = lowerText.indexOf(lowerTarget);
						while (pos !== -1) {
							if (foundIndex === targetIndex) {
								// This is the occurrence we want to select
								const range = document.createRange();
								range.setStart(node, pos);
								range.setEnd(node, pos + occText.length);
								
								// Select the range
								const selection = window.getSelection();
								selection.removeAllRanges();
								selection.addRange(range);
								return true;
							}
							foundIndex++;
							pos = lowerText.indexOf(lowerTarget, pos + 1);
						}
					}
				}
				return false;
			}, occurrence.text, i);
			
			if (!found) {
				if (VERBOSE) console.log(`    Could not find text to select: ${occurrence.text}`);
				continue;
			}
			
			await sleep(200);
			
			// Apply font size using the select dropdown approach (single time)
			try {
				const applied = await page.evaluate(() => {
					const fontSizeSelect = document.querySelector('#font-size, select.size-selection');
					if (fontSizeSelect) {
						// Set to a larger font size
						const largerSizes = ['18', '20', '24', '28', '32', '36'];
						
						// Get available options
						const options = Array.from(fontSizeSelect.options || fontSizeSelect.querySelectorAll('option'));
						const availableValues = options.map(opt => opt.value).filter(v => v && v !== 'dummy');
						
						// Find a good larger size
						let selectedSize = largerSizes.find(size => availableValues.includes(size)) || availableValues[Math.max(0, availableValues.length - 1)];
						
						if (!selectedSize && availableValues.length > 0) {
							selectedSize = availableValues.find(v => parseInt(v, 10) > 14) || availableValues[0];
						}
						
						if (selectedSize) {
							fontSizeSelect.value = selectedSize;
							// Trigger the change event that the plugin listens for
							const changeEvent = new Event('change', { bubbles: true });
							fontSizeSelect.dispatchEvent(changeEvent);
							return selectedSize;
						}
					}
					return null;
				});
				
				if (applied) {
					styled++;
					if (VERBOSE) console.log(`    ✓ Applied font size: ${applied}`);
				} else {
					if (VERBOSE) console.log(`    ✗ Could not apply font size`);
				}
			} catch (e) {
				if (VERBOSE) console.log(`    ✗ Error applying font size: ${e.message}`);
			}
			
			await sleep(300);
			
			// Clear selection
			await editorFrame.evaluate(() => {
				const selection = window.getSelection();
				selection.removeAllRanges();
			});
			
		} catch (e) {
			if (VERBOSE) console.log(`  Error styling occurrence: ${e.message}`);
		}
		
		await sleep(100 + Math.random() * 100);
	}
	
	if (VERBOSE) console.log(`  Total styled: ${styled}`);
	return styled;
}

// Main
(async () => {
	// Show help and exit if requested
	if (HELP) {
		console.log(`
Botstyler v1 - Automated styling for etherpad documents

Usage:
  node botstyler.js [options] [--padIDs pad1 pad2 ...]
  
Options:
  --force         Process all pads (not just autoposted ones)
  --redo          Ignore processed pads log and reprocess everything
  --start-from STRING  Start processing from exact pad 'STRING' (preserves API order)
  --by-recent     Process pads by most recent edit time
  --verbose       Show detailed output (default is concise)
  --random        Process pads in random order (good for multiple instances)
  --headful       Run with visible browser window
  --trial-limit N Limit processing to N pads for testing
  --padIDs ...    Process only specified pad IDs
  --help, -h      Show this help message

Examples:
  node botstyler.js                          # Style autoposted pads
  node botstyler.js --force                  # Style all pads
  node botstyler.js --padIDs teaching art    # Style specific pads
  node botstyler.js --trial-limit 3          # Test on 3 pads
  node botstyler.js --headful --verbose      # Debug mode
		`);
		return;
	}

	if (!APIKEY) {
		console.error('ETHERAPI environment variable is required');
		process.exit(1);
	}

	console.log('🎨 Botstyler v1 - Automated styling for etherpad documents');
	
	// Get all pads
	const allPads = await padUniverse();
	if (VERBOSE) console.log(`Found ${allPads.length} total pads`);

	// Determine targets based on flags
	let targets = [];
	if (PAD_IDS && PAD_IDS.length > 0) {
		targets = PAD_IDS.filter(p => allPads.includes(p));
		if (VERBOSE) console.log(`Specific pads: processing ${targets.length} of ${PAD_IDS.length} requested`);
		else console.log(`Processing ${targets.length} specific pads`);
	} else if (FORCE) {
		targets = allPads;
		if (VERBOSE) console.log(`Force mode: processing all ${targets.length} pads`);
		else console.log(`Processing all ${targets.length} pads`);
	} else {
		if (VERBOSE) console.log('Finding autoposted pads...');
		targets = await autoposted(allPads);
		if (VERBOSE) console.log(`Found ${targets.length} autoposted pads`);
		else console.log(`Processing ${targets.length} autoposted pads`);
	}

	// Handle processed pads filtering - resume by default unless --redo
	const logData = loadProcessedPads();
	let processedPads = logData.processed;
	let inProgressPads = logData.in_progress;

	if (!REDO) {
		if (processedPads.size > 0 || inProgressPads.size > 0) {
			const beforeCount = targets.length;
			targets = targets.filter(padId => !processedPads.has(padId) && !inProgressPads.has(padId));
			if (VERBOSE) {
				console.log(`Resuming: filtered out ${beforeCount - targets.length} already processed/in-progress pads`);
				console.log(`Remaining pads to process: ${targets.length}`);
			} else {
				console.log(`Resuming: ${targets.length} remaining, ${processedPads.size} completed, ${inProgressPads.size} in-progress`);
			}
		}
	} else {
		if (VERBOSE) console.log('Redo mode: ignoring processed pads log, will process all targets');
		else console.log('Redo mode: reprocessing all targets');
	}

	// Handle random processing for multi-instance coordination
	if (RANDOM && targets.length > 0) {
		// Shuffle the targets array
		for (let i = targets.length - 1; i > 0; i--) {
			const j = Math.floor(Math.random() * (i + 1));
			[targets[i], targets[j]] = [targets[j], targets[i]];
		}
		if (VERBOSE) console.log('Random mode: shuffled targets for multi-instance processing');
		else console.log('Random processing order enabled');
	}

	// Handle trial mode - pick random unprocessed pads for testing
	if (TRIAL && targets.length > 0) {
		if (targets.length > TRIAL) {
			// If not already randomized, shuffle for trial
			if (!RANDOM) {
				for (let i = targets.length - 1; i > 0; i--) {
					const j = Math.floor(Math.random() * (i + 1));
					[targets[i], targets[j]] = [targets[j], targets[i]];
				}
			}
			targets = targets.slice(0, TRIAL);
		}
		console.log(`Trial mode: processing ${targets.length} pads`);
	}

	if (targets.length === 0) {
		console.log('No pads to process');
		return;
	}

	// Launch browser
	const browser = await puppeteer.launch({
		headless: !HEADFUL,
		args: ['--no-sandbox', '--disable-setuid-sandbox']
	});

	const page = await browser.newPage();
	await page.setViewport({ width: 1200, height: 800 });

	let totalStyled = 0;
	let processed = 0;

	console.log(`Starting styling process for ${targets.length} pads...`);

	// Process cleanup handler
	process.on('SIGINT', async () => {
		console.log('\n🛑 Interrupted by user');
		await browser.close();
		process.exit(0);
	});

	try {
		for (const padId of targets) {
			// Mark as in progress
			inProgressPads.add(padId);
			saveProcessedPads(processedPads, inProgressPads);

			try {
				const styled = await stylePad(page, padId, padId); // Using padId as the title to look for
				totalStyled += styled;
				processed++;

				if (VERBOSE) {
					console.log(`✓ ${padId}: styled ${styled} occurrences`);
				} else {
					process.stdout.write(`${padId}: +${styled} styled...\r`);
				}

				// Mark as processed
				inProgressPads.delete(padId);
				processedPads.add(padId);
				saveProcessedPads(processedPads, inProgressPads);

			} catch (e) {
				if (VERBOSE) console.log(`✗ ${padId}: ${e.message}`);
				else console.log(`\n✗ ${padId}: failed`);
				
				// Remove from in-progress but don't mark as processed
				inProgressPads.delete(padId);
				saveProcessedPads(processedPads, inProgressPads);
			}

			await sleep(1000 + Math.random() * 2000);
		}
	} finally {
		await browser.close();
	}

	console.log(`\n🎨 Styling complete: ${processed}/${targets.length} pads processed, ${totalStyled} total stylings applied`);
})().catch(e => {
	console.error('Fatal error:', e);
	process.exit(1);
});