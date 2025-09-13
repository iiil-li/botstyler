# Botstyler

Automated styling bot for etherpad documents. A spinoff of botlinker that applies visual styling instead of adding links.

## Overview

Botstyler processes etherpads from compressions.cc and automatically styles text based on configurable rules. The initial proof of concept increases the font size of text that matches the pad title.

## Features

- **Automated Pad Processing**: Sequentially processes etherpads from your compressions.cc site
- **Title Styling**: Finds occurrences of the pad title within the document and increases their font size
- **Resume Support**: Tracks processed pads and resumes from where it left off
- **Flexible Targeting**: Process all pads, autoposted pads, or specific pad IDs
- **Trial Mode**: Test on a limited number of pads before full deployment
- **Multiple Sorting Options**: Process by API order, recent edits, or random order

## Installation

1. Clone or copy this directory
2. Install dependencies:
   ```bash
   npm install
   ```
3. Set up your environment variable:
   ```bash
   export ETHERAPI=your_etherpad_api_key
   ```

## Usage

### Basic Usage
```bash
# Style autoposted pads (default)
node botstyler.js

# Style all pads
node botstyler.js --force

# Style specific pads
node botstyler.js --padIDs teaching art music

# Test mode - process only 3 pads
node botstyler.js --trial-limit 3

# Debug mode with visible browser
node botstyler.js --headful --verbose
```

### Command Line Options

- `--force` - Process all pads (not just autoposted ones)
- `--redo` - Ignore processed pads log and reprocess everything
- `--start-from STRING` - Start processing from exact pad 'STRING'
- `--by-recent` - Process pads by most recent edit time
- `--verbose` - Show detailed output (default is concise)
- `--random` - Process pads in random order (good for multiple instances)
- `--headful` - Run with visible browser window (useful for debugging)
- `--trial-limit N` - Limit processing to N pads for testing
- `--padIDs ...` - Process only specified pad IDs
- `--help, -h` - Show help message

## How It Works

1. **Pad Discovery**: Connects to the etherpad API to get list of available pads
2. **Filtering**: Filters pads based on your criteria (autoposted, specific IDs, etc.)
3. **Browser Automation**: Uses Puppeteer to open each pad in a browser
4. **Text Analysis**: Searches for occurrences of the pad title within the document
5. **Styling Application**: Selects matching text and applies larger font size using etherpad's formatting toolbar
6. **Progress Tracking**: Saves progress to `botstyler_processed.json` for resumability

## Configuration

The tool uses these environment variables:
- `ETHERAPI` - Your etherpad API key (required)
- `BASE` - Base URL for your etherpad instance (defaults to https://compressions.cc)

## Files

- `botstyler.js` - Main script
- `package.json` - Node.js dependencies
- `stopwords.js` - List of common words to filter out
- `botstyler_processed.json` - Tracks processed pads (auto-generated)
- `styling.json` - Chrome recorder session showing manual styling process

## Development

The styling logic is based on a Chrome recorder session (`styling.json`) that captured the manual process of:
1. Selecting text containing the pad title
2. Opening the font size dropdown
3. Applying a larger font size

The bot replicates this process programmatically for each occurrence of the pad title.

## Future Enhancements

- Support for different styling rules (color, bold, italic, etc.)
- Configurable target words/phrases beyond just pad titles
- Support for multiple styling operations per pad
- Integration with different etherpad instances

## Troubleshooting

- Use `--headful --verbose` to see what the browser is doing
- Use `--trial-limit 1` to test on a single pad
- Check that your `ETHERAPI` environment variable is set correctly
- Ensure you have proper permissions on the target etherpad instance