# AnyaXML

Format and check XML documents in Visual Studio Code.

![AnyaXML formatting, validating, and previewing XML as a table with Excel export](media/demo.gif)

## Requirements

- **PowerShell** is required to format or minify XML documents of any size, and to validate files over 50 MiB. The extension looks for `pwsh` on macOS and Linux, or `powershell.exe` on Windows. If it is installed somewhere else, set `anyaxml.powershellExecutable` to its executable path in VS Code Settings.

## Use AnyaXML

For regular XML files, either right-click in the editor or right-click the file in Explorer. Choose:

- **AnyaXML: Format XML Document** to format the document. Each level is indented with a tab by default; set `anyaxml.indent` to `2` or `4` for spaces, or to `editor` to follow the file's editor indentation. The output keeps the source's BOM and only has an XML declaration if the source did. Large file conversions use streaming mode.
- **AnyaXML: Minify XML Document** to put the XML on one line by removing the indentation between tags. Everything else is copied exactly as written: values, attributes and their quotes, entities, CDATA sections, comments, the XML declaration, the encoding and BOM. Spacing inside text and mixed content stays, for example `<p>Hello <b>world</b> !</p>`, and so does content under `xml:space="preserve"`. A line break that is part of a value, comment or CDATA section is kept as-is, so that part of the output stays on its own line. For a regular open document, this replaces its contents; use Undo to reverse it.
- **AnyaXML: Validate XML** to check that the document is well-formed. The first syntax error appears in the Problems panel.
- **AnyaXML: Preview XML as Table** to open a side-by-side table preview. AnyaXML detects a repeated parent element group for rows, favoring the parent over nested repeated child groups. Columns put parent attributes first, followed by direct child tags, then nested fields in the order they appear in the XML. An attribute such as `count` stays just before the elements it describes, and repeats that only appear in later rows stay next to the rest of their group. Nested repeated record groups are expanded into one-based indexed columns (for example, `Column[1].Tag` and `Column[2].Tag`); elements that occur once stay unindexed. If a group repeats in any row, its indexed columns stay aligned across all rows. Use the filter and page controls to browse the rows. Use the exact-filter icon beside **Export** to switch between substring and exact-value matching. The green **Export** button saves all rows matching the current filter as a real Excel workbook (`.xlsx`), not only the visible page. Values are stored as text so Excel keeps identifiers, dates, and formula-like strings as shown. The workbook contains the flattened preview table; the XML source is unchanged. Files over 50 MiB are read directly from disk, so they do not need to be synchronized with the editor.

### Large files

- VS Code cannot synchronize files over 50 MiB with extensions, so keep these files closed in the editor.
- Right-click the file in Explorer to run a command directly from disk:
  - **AnyaXML: Format XML Document** saves a separate `*_formatted.xml` copy.
  - **AnyaXML: Minify XML Document** saves a separate `*_minified.xml` copy.
  - **AnyaXML: Validate XML** checks the file and reports the first syntax error.
- Large-file validation, formatting and minifying show a progress bar that names what is happening (Validating, Checking, Formatting or Minifying) and how far along it is. Select **Cancel** on the notification to stop; no partial output file is left behind. Formatting or minifying an open document over 10 MiB shows the same progress bar. Large-file previews and refreshes report read progress while scanning the file.
- If the source name already ends in `_formatted` or `_minified`, AnyaXML reuses that base name instead of appending another marker. It also recognizes the older one-line suffix on files made with a previous version. If the destination already exists, AnyaXML adds a number. Formatting and minifying leave the original unchanged.

Validation shows a green or red result in the status bar and a message with the error location. VS Code cannot show editor diagnostics or live validation for these files because they cannot be opened in the editor.

You can also run these commands from the Command Palette (`Cmd+Shift+P` on macOS, `Ctrl+Shift+P` on Windows/Linux). **Format Document** also uses AnyaXML for XML files.

## Validation status

The status bar shows green when the active XML file is valid and red when it has a syntax error. Hover over the status to see the error location and message; click it to validate again. Validation runs after edits (debounced by 500 ms) and when you save.

To check another file, click the status bar or run **AnyaXML: Validate XML** from the Command Palette or a context menu.

Validation checks XML syntax and well-formedness. It does not validate an XML Schema (XSD).

## Privacy

See the [Privacy Policy](https://privacy.sanyam.dev) for privacy information about my projects.
