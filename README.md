# Resume Builder

A browser-based, what-you-see-is-what-you-get resume editor. You edit text directly on an A4 page and download it as a PDF. It has no dependencies.

## Run

```
npm start
```

or

```
node server.js
```

Then open http://localhost:5173. You can also open `index.html` directly in a browser, but then edits are saved in that browser only.

## Host it online (GitHub Pages)

1. Push the project to GitHub.
2. In the repository, open **Settings**, then **Pages**. Set **Source** to **Deploy from a branch**, then choose `main` and `/ (root)`, and click **Save**.
3. After a minute or two the site is live at `https://<your-user>.github.io/<repository>/`. Every push to `main` updates it.

The online version keeps each visitor's resumes in their own browser and never uploads them.

**Save to a folder on your computer (Chrome or Edge):** click the save status, then **Choose folder**, and pick or create a folder such as `C:\Resume`. Every edit is then saved there too, with the same files the local server uses: `resume-data.json`, the `resumes` folder, and backups in `backups`. So you can use the same folder with both. The browser remembers the folder; after a browser restart it may ask once more, so click the save status and choose **Allow**. If the folder already has a different version of a resume, the folder's version is used and the browser's version is kept as a separate resume, so nothing is overwritten. Firefox and Safari can't save to a folder, so use Import / export there.

Download PDF opens the print window: choose **Save as PDF** there and pick any folder. One-click PDF export, with a copy saved next to the resume, needs the local server (`npm start`).

Working on the code? See the [developer guide](DEVELOPER.md).

## Features

- **Several resumes:** keep a version for each job. Open **My resumes** (the first tool on the left) to create a blank one, duplicate the open one, import a JSON backup as a new resume, or switch between them. Each has its own content and design and saves on its own: the first in `resume-data.json`, the others in the `resumes` folder next to it. Deleting asks first, then moves the file to `resumes\deleted`, so you can still recover it. Your only resume can't be deleted.
- **Edit on the page.** Click any text to change it. Press Enter in a bullet to add a new bullet. Press Backspace in an empty bullet to remove it. If you paste a list into a bullet, it splits into separate bullets.
- **Sections:** Summary, Experience, Education, Projects, Skills (tags), Languages (with 1–5 ratings), Certifications, Key Achievements, Strengths, Volunteering, Interests and Custom.
- **Hover toolbars:** add, move or delete entries and sections, add bullets, and move a section to the other column.
- **Rearrange:** drag sections to reorder them or move them between columns.
- **Templates:** 9 single-column templates (Simple, Professional, Executive, Left headings, Timeline, Minimal, Elegant, Classic, ATS plain) and 2 two-column templates (Double column, Sidebar). Pick the template color at the top of the Templates panel; the template previews are drawn in that color.
- **Section styles:** every section has its own layout options. Pick one from the **Style** button in the section's hover toolbar, or set them all from the list in Design & font.
  - Experience, Education, Projects, Volunteering, Custom: Standard, Compact, Dates on left
  - Skills: Tags, Bullet list, Comma list, Skill bars (1–5)
  - Interests: Tags, Bullet list, Comma list
  - Languages: Dots, Bar, Text only
  - Achievements, Strengths: With icons, Plain, Two-column grid
  - Summary: Paragraph, Callout
  - Certifications: Standard, Compact
- **Section spacing:** each section has its own spacing. Drag the small handle under a section to change the space below it, or use the sliders in its Style menu ("Space below section" and "Space between entries"). Reset spacing returns to the defaults.
- **Clean editing:** empty optional fields, such as a blank company description, stay hidden until you click into that entry.
- **Page view:** you edit directly on separate page sheets, each the size of a printed page, with a gap between them. Pages break exactly where the PDF will. An entry, a tag block or a heading that would be cut across a page moves to the next sheet, and a heading always moves with its first entry. The Sidebar template's colored column is drawn on each sheet.
- **Preview:** the Preview button switches the same view into reading mode. Placeholders, toolbars and outlines are hidden and the text can't be edited. Click Edit, or press Esc, to go back.
- **Page size:** A4, US Letter or US Legal. The page, the page-break guides and the PDF all follow the chosen size.
- **Design & font:** accent color (preset or custom), title color (name, section titles and entry titles), body text color, separate fonts for headings (name, headline, section titles) and body text from 10 choices, heading style, font size, line height, spacing, margins, column width and a profile photo.
- **Resume check:** a live 0–100 score covering contact details, summary length, quantified bullets, action verbs, bullet length, skills, pronouns and page count.
- **Saving:** every edit is saved automatically, both in the browser and in `C:\Resume\resume-data.json`, with automatic backups in `C:\Resume\backups`. The newest copy opens next time. Use the Save button or Ctrl+S to save at once; click the save status to see where it's stored.
- **Choose where it's saved:** click the save status, paste a folder path into **Save folder** (for example `D:\Documents\Resume`) and click **Change**. The resume moves there, and its backups and PDF copies are saved there from then on. The app remembers the folder after a restart. The folder is created if it doesn't exist. Files in the old folder are left in place, and a resume already in the new folder is kept under a new name. Undo and redo with Ctrl+Z and Ctrl+Y. Export and import JSON backups.
- **PDF:** "Download PDF" (or Ctrl+P) creates the PDF directly, with no print dialog. Phone, email, LinkedIn and website stay clickable. The file downloads and a copy is saved next to your resume, in `C:\Resume`. This needs the local server (`npm start`) and Google Chrome or Microsoft Edge installed; without them, the print window opens instead. There, choose **Save as PDF**, not "Microsoft Print to PDF", which removes the links. Empty placeholders and the editing tools are never in the PDF.

## Files

- `index.html`: the app shell
- `styles.css`: styles for the app and the resume, including print styles
- `app.js`: state, rendering, editing, panels and the resume check
- `server.js`: a small local server that also saves the resume to `resume-data.json`
- `test/`, `scripts/`: automated tests and checks. Run them with `npm run verify`
- `DEVELOPER.md`: how the code works and how to extend it
