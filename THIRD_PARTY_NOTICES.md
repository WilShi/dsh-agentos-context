# Third-Party Notices

agentOS context includes components derived from an Apache-2.0 upstream memory package. Its original license notice is distributed as `LICENSE.attribution`; the package's own license is in `LICENSE`.

Runtime interfaces and dependencies used by this package include:
- DeepSeek Harness packages 0.1.5-rc.2 and Cordis 4.0.2 (see each installed package for its license).
- @melandlabs/opencontext 0.5.1 and @melandlabs/env-config 0.4.0.
- better-sqlite3 12.x and sqlite-vec 0.1.x for local memory and vector indexes.
- @huggingface/transformers 3.8.x for optional on-device multilingual embeddings.
- officeparser 8.6.0 (MIT) for local DOCX/XLSX/PPTX/PDF/ODF/RTF/EPUB text extraction. Its runtime dependencies include @xmldom/xmldom, fflate, file-type, pdfjs-dist and tesseract.js under their respective licenses. OCR is disabled by this plugin.
- React 18.3.1 and the DSH native UI primitives for client presentation.
- Three.js 0.186.1 (MIT) for the optional WebGL 3D knowledge-graph view; it is bundled into the client artifact.

This notice does not replace the license files distributed by those projects.
