// PT-15 synthetic fixture: replaces the former real-job samples with completely
// fictional extraction artefacts from a two-page demo paper ("windowed note
// summaries").  Semantics are unchanged: every entry in `reviseUntranslatedSamples`
// must stay outside the "must translate" predicate (pseudo-code, figure/table
// label rows, pure maths, extraction residues), while the prose/heading samples in
// this file must stay countable as translatable prose.
export const reviseUntranslatedSamples = [
  {
    "id": "b0114",
    "kind": "other",
    "text": "\\(f_{n}\\) \\(f_{1}\\) \\(w\\) \\(w\\) \\(w\\) \\(w\\) \\(\\mathrm{rank}\\) \\(\\mathrm{rank}\\) \\(\\mathrm{rank}\\) \\(w\\) \\(w\\) \\(w\\) \\(w\\) \\(f_{1}^{'}\\) \\(f_{n}^{'}\\) \\(\\mathrm{flush}\\)"
  },
  {
    "id": "b0392",
    "kind": "paragraph",
    "text": "W-Begin W-Finish \\(\\mathrm{Reindexing}\\)"
  },
  {
    "id": "b0394",
    "kind": "paragraph",
    "text": "W-Pause \\(\\mathrm{Active}\\) O-Close W-Flush"
  },
  {
    "id": "b0638",
    "kind": "paragraph",
    "text": "1 \\(\\mathrm{lookup}(k,\\nu)\\) 2 table.lookup(key, meta) 3 return slot[key]"
  },
  {
    "id": "b0640",
    "kind": "paragraph",
    "text": "\\(e: \\mathfrak{E}_{w}\\) cache.attach"
  },
  {
    "id": "b0658",
    "kind": "paragraph",
    "text": "1 async function drain(reader, guard) 2 slot \\(\\leftarrow\\) callback() 3 undo \\(\\leftarrow\\) id while guard()"
  },
  {
    "id": "b0659",
    "kind": "paragraph",
    "text": "4 5 (value, done) \\(\\leftarrow\\) await slot.next() 6 if value then undo \\(\\leftarrow \\mathrm{value} \\circ \\mathrm{undo}\\)"
  },
  {
    "id": "b0660",
    "kind": "heading",
    "text": "if done then break"
  },
  {
    "id": "b0661",
    "kind": "paragraph",
    "text": "8 return undo 9 function track(store, callback) 10 armed \\(\\leftarrow\\) true 11 job \\(\\leftarrow\\) drain(callback, () \\(\\mapsto\\) armed) 12 async function close()"
  },
  {
    "id": "b0662",
    "kind": "heading",
    "text": "if not armed then return"
  },
  {
    "id": "b0663",
    "kind": "paragraph",
    "text": "14 armed \\(\\leftarrow\\) false 15 undone \\(\\leftarrow\\) await job 16 undone() 17 store.close \\(\\leftarrow \\mathrm{close} \\circ \\mathrm{store}.\\mathrm{close}\\) return close"
  },
  {
    "id": "b0674",
    "kind": "paragraph",
    "text": "1 function read(store, key) 2 slot \\(\\leftarrow\\) store.table[key] \\(\\triangleright\\) \\(\\rho(k)\\) 3 return store.slot[slot] \\(\\triangleright\\) \\(\\sigma(\\rho(k))\\) 4 function write(store, key, value) 5 function callback() 6 slot \\(\\leftarrow\\) store.table[key] \\(\\triangleright\\) \\(\\rho(k)\\) 7 store.slot[slot] \\(\\leftarrow\\) value \\(\\triangleright\\) \\(\\sigma[\\rho(k) \\mapsto v]\\) 8 notify(store, [key])"
  },
  {
    "id": "b0675",
    "kind": "heading",
    "text": "return function()"
  },
  {
    "id": "b0676",
    "kind": "paragraph",
    "text": "9 10 delete store.slot[slot] \u25b7 \\(\\sigma\\setminus\\rho(k)\\) notify(store, [key])"
  },
  {
    "id": "b0677",
    "kind": "paragraph",
    "text": "11 12 return store.track(callback)"
  },
  {
    "id": "b0681",
    "kind": "paragraph",
    "text": "1 function notify(store, keys) 2 affected \\(\\leftarrow\\emptyset\\) 3 for entry in all_entries do 4 for key in keys do 5 if key \\(\\in\\) entry.attach and entry.store.table[key] \\(=\\) store.table[key] then 6 refresh(entry) 7 affected \\(\\leftarrow\\) affected \\(\\cup\\) {entry}"
  },
  {
    "id": "b0683",
    "kind": "paragraph",
    "text": "9 return affected"
  },
  {
    "id": "b0690",
    "kind": "paragraph",
    "text": "1 function use(store, view, config) 2 function callback() 3 refresh(entry)"
  },
  {
    "id": "b0691",
    "kind": "heading",
    "text": "return function()"
  },
  {
    "id": "b0693",
    "kind": "paragraph",
    "text": "unload(entry) 7 entry \\(\\leftarrow\\) Entry(parent: store, attach: view.attach) 8 entry.store \\(\\leftarrow\\) store[entry \\(\\mapsto\\) entry] 9 entry.apply \\(\\leftarrow\\) () \\(\\mapsto\\) view.apply(entry.store, config) 10 store.track(callback) 11 return entry"
  },
  {
    "id": "b0696",
    "kind": "paragraph",
    "text": "1 function advance(entry)"
  },
  {
    "id": "b0698",
    "kind": "paragraph",
    "text": "3 if target \\(=\\) entry.target then return 4 entry.target \\(\\leftarrow\\) target 5 if entry.lazy then return 6 if target \\(\\neq\\perp\\) then 7 entry.state \\(\\leftarrow\\) PENDING 8 entry.lazy \\(\\leftarrow \\mathrm{create}_{\\mathrm{job}}(\\mathrm{advance}(\\mathrm{entry}))\\)"
  },
  {
    "id": "b0702",
    "kind": "paragraph",
    "text": "17 if entry.target \\(=\\) target0 then 18 entry.state \\(\\leftarrow\\) READY notify(entry.store, supplied(entry))"
  },
  {
    "id": "b0703",
    "kind": "paragraph",
    "text": "19 20 entry.lazy \u2190 null"
  },
  {
    "id": "b0714",
    "kind": "paragraph",
    "text": "1 function resolve(store, key) 2 entry \\(\\leftarrow\\) store.entry"
  },
  {
    "id": "b0716",
    "kind": "paragraph",
    "text": "4 if key \\(\\in\\) entry.confirmed then return entry.confirmed[key] 5 if key \\(\\in\\) entry.attach then throw DORMANT_ACCESS 6 if entry \\(=\\) root then throw UNDECLARED_ACCESS 7 entry \\(\\leftarrow\\) entry.parent.entry"
  },
  {
    "id": "b0737",
    "kind": "heading",
    "text": "for k in \u0394 do"
  },
  {
    "id": "b0738",
    "kind": "paragraph",
    "text": "6 entry.store[\\(\\delta_{k}\\)] \\(\\leftarrow\\) fresh tag 7 diff[\\(k\\)] \\(\\leftarrow\\) (\\(\\rho(k)\\), \\(\\rho^{'}(k)\\), entry.store[\\(\\delta_{k}\\)], slot[\\(\\rho(k)\\)].entry.store[\\(\\delta_{k}\\)]) 8 entry.store[table] \\(\\leftarrow\\rho^{'}\\) 9 advance(entry.entry)"
  },
  {
    "id": "b0739",
    "kind": "heading",
    "text": "for k in \u0394 do"
  },
  {
    "id": "b0748",
    "kind": "paragraph",
    "text": "1 function classify(staged, external) 2 accepted \\(\\leftarrow\\) staged 3 declined \\(\\leftarrow\\) external 4 pending \\(\\leftarrow\\emptyset\\) 5 for url in staged do"
  },
  {
    "id": "b0749",
    "kind": "paragraph",
    "text": "6 pending \\(\\leftarrow\\) pending \\(\\cup (\\mathrm{get}_{\\mathrm{entry}}(\\mathrm{url}) \\setminus\\) (accepted \\(\\cup\\) declined))"
  },
  {
    "id": "b0751",
    "kind": "paragraph",
    "text": "8 progress \\(\\leftarrow\\) false 9 for url in pending do 10 if \\(\\mathrm{get}_{\\mathrm{entry}}(\\mathrm{url}) \\cap\\) accepted \\(\\neq\\emptyset\\) then 11 accepted \\(\\leftarrow\\) accepted \\(\\cup\\) {url} 12 pending \\(\\leftarrow\\) pending \\(\\setminus\\) {url} 13 progress \\(\\leftarrow\\) true 14 else if \\(\\mathrm{get}_{\\mathrm{entry}}(\\mathrm{url}) \\subseteq\\) declined then 15 declined \\(\\leftarrow\\) declined \\(\\cup\\) {url} 16 pending \\(\\leftarrow\\) pending \\(\\setminus\\) {url} 17 progress \\(\\leftarrow\\) true"
  },
  {
    "id": "b0757",
    "kind": "paragraph",
    "text": "1 function get_edge(root, declined) 2 edges \\(\\leftarrow\\emptyset\\) 3 function traverse(url) 4 if url \\(\\in\\) edges or url \\(\\in\\) declined then return"
  },
  {
    "id": "b0759",
    "kind": "paragraph",
    "text": "6 for child in get_links(url) do traverse(child) traverse(root)"
  },
  {
    "id": "b0760",
    "kind": "paragraph",
    "text": "7 8 return edges 9 function detect(entries, accepted, declined) 10 stale \\(\\leftarrow\\emptyset\\) 11 for entry in entries do 12 tree \\(\\leftarrow \\mathrm{get}_{\\mathrm{edge}}(\\mathrm{entry}.\\mathrm{url},\\mathrm{declined})\\) 13 if tree \\(\\cap\\) accepted \\(\\neq\\emptyset\\) then 14 accepted \\(\\leftarrow\\) accepted \\(\\cup\\) tree 15 stale \\(\\leftarrow\\) stale \\(\\cup\\) {entry} 16 return stale"
  },
  {
    "id": "b0764",
    "kind": "paragraph",
    "text": "1 function refresh_plan(store, accepted, stale) 2 backup \\(\\leftarrow \\mathrm{invalidate}_{\\mathrm{caches}}(\\mathrm{accepted})\\)"
  },
  {
    "id": "b0766",
    "kind": "paragraph",
    "text": "4 for entry in stale do 5 entry.entry.close() 6 entry.entry \\(\\leftarrow\\) store.use(load(entry.url), entry.config) 7 catch error restore_caches(backup)"
  },
  {
    "id": "b0767",
    "kind": "paragraph",
    "text": "8 9 for entry in stale do entry.entry.close()"
  },
  {
    "id": "b0768",
    "kind": "paragraph",
    "text": "10 11 entry.entry \\(\\leftarrow\\) store.use(backup[entry.url], entry.config) 12 throw error"
  },
  {
    "id": "b0468",
    "kind": "paragraph",
    "text": "O-Insert undefined Dormant idW dom(Fw) O-Retire unconstrained unchanged idW \u03c4n O-Remove Dormant undefined idW dom(Fw) W-Begin Dormant Reindexing(en, idW, \u03c9) idW \u03b8n W-Step Reindexing(i, g, \u03c9) Reindexing(i\u2032, g \u2218 h, \u03c9) pr1 \u2218 i \u03b8n W-Finish Reindexing(i, g, \u03c9) Active(g \u2218 h, \u03c9) pr1 \u2218 i \u03b8n"
  },
  {
    "id": "b0470",
    "kind": "paragraph",
    "text": "W-Leave Active(g, \u03c9) Closing(g, \u03c9) idW \u03b8n W-Finish Closing(g, \u03c9) Dormant g \u03b8n"
  },
  {
    "id": "b0692",
    "kind": "paragraph",
    "text": "4 return function() 5 entry.target \u2190 \u22a5 6 unload(entry) 7 entry \u2190 Entry(parent: store, i"
  },
  {
    "id": "b0697",
    "kind": "paragraph",
    "text": "1 function advance(entry) 2 target \u2190 target(w, n) 3 if target = entry.target"
  },
  {
    "id": "b0758",
    "kind": "paragraph",
    "text": "4 if url \u2208 edges or url \u2208 a 5 edges \u2190 edges \u222a {url} 6 for child in get_lin"
  }
];

export const reviseProseSamples = [
  {
    "id": "b0005",
    "kind": "abstract",
    "text": "This demo report describes a small windowed note reader. It keeps one summary window per note and refreshes the window whenever the note changes. The sample exists only to exercise the bilingual reader, so every number in it is illustrative rather than measured."
  },
  {
    "id": "b0011",
    "kind": "paragraph",
    "text": "2. The Demo Algorithm . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . 7"
  },
  {
    "id": "b0012",
    "kind": "paragraph",
    "text": "3. A Worked Example . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . 9 3.1. Two Notes on One Page . . . . . . . . . . . . . . . . . . . . . . . . . . . . 11"
  },
  {
    "id": "b0013",
    "kind": "paragraph",
    "text": "4. Demonstration Notes . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . 14"
  },
  {
    "id": "b0014",
    "kind": "paragraph",
    "text": "Appendix A. Sample Data . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . . 16 Appendix B. Open Questions . . . . . . . . . . . . . . . . . . . . . . . . . . . . 17"
  }
];

// Synthetic demo counts for the revise narrative (a demo batch of 120 candidate
// blocks, 44 flagged before the shared predicate, 30 artefacts excluded).
export const reviseRealCounts = { oldDenominator: 120, untranslated: 44, excludedByPredicate: 30, newDenominator: 90 };

// PT-15 synthetic counter-fixture: extraction residues from the demo batch
// (reference author lists, reference continuations, table-cell leaks,
// author-corner/front-matter lines and URL/DOI residues).  They must all stay
// outside the "must translate" predicate.
export const reviseGateArtifactSamples = [
  {
    "id": "b0157",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "reference-author-entry",
    "text": "Ada Demo, Ben Example, Cara Sample"
  },
  {
    "id": "b0229",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "reference-author-entry",
    "text": "Dana Template, Evan Placeholder, Frank Mock"
  },
  {
    "id": "b0211",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "reference-author-entry",
    "text": "Grace Stub, Heidi Dummy, Ivan Sample"
  },
  {
    "id": "b0162",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "reference-author-entry",
    "text": "Judy Demo, Karl Example, and Lena Mock."
  },
  {
    "id": "b0662",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "reference-author-entry",
    "text": "A. Demo, B. Example, C. Sample, D. Template, E. Placeholder, F. Mock, G. Stub, H. Dummy, I. Sample, J. Demo, K. Example, L. Mock, M. Test, N. Dummy, O. Stub,"
  },
  {
    "id": "b0200",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "reference-author-entry",
    "text": "P. Demo, Q. Example, R. Sample, S. Template, T. Placeholder, U. Mock, V. Stub, W. Dummy, X. Sample, Y. Demo, Z. Test,"
  },
  {
    "id": "b0252",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "reference-author-entry",
    "text": "Richard Demo, Alex Example, Jean Sample, Jason Template,"
  },
  {
    "id": "b0297",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "reference-continuation",
    "text": "fictional note readers in practice. In Advances in demo systems"
  },
  {
    "id": "b0140",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "reference-continuation",
    "text": "the demo handbook. arXiv preprint arXiv:2601.00001, 2026."
  },
  {
    "id": "b0232",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "reference-continuation",
    "text": "The demo window model. In Proceedings of the Demo Workshop, pages 1\u20138, 2026."
  },
  {
    "id": "b0847",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "table-leak",
    "text": "1.0 DemoLM Small"
  },
  {
    "id": "b0906",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "table-leak",
    "text": "216:216 DemoLM Small"
  },
  {
    "id": "b0853",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "table-leak",
    "text": "1.0 DemoLM Medium 7.42E+00 6.41E+20 356"
  },
  {
    "id": "b0253",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "table-leak",
    "text": "SampleWeb 1.9 TB"
  },
  {
    "id": "b0735",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "table-leak",
    "text": "83.1 demo_task"
  },
  {
    "id": "b1228",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "table-leak",
    "text": "2.08 2.71 3.09 3.15 16.3 8.34 20.2 19.9 0.55 15.4 23.0 26.3 30.6 33.2 35.6 38.6 1.25 20.7 25.8 29.2 33.1 34.8 37.0 39.5 Dm\\(\\rightarrow\\)En 16"
  },
  {
    "id": "b0336",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "table-leak",
    "text": "4.1 Trillion 175 Billion 4.54e+24 4.3 Trillion 1.26e+24 12.0 Trillion 280 Billion 1.18e+25 7.1 Trillion 3.52e+25 20.1 Trillion 520 Billion 4.19e+25 13.4 Trillion 1.36e+26 43.5 Trillion 1 Trillion 1.59e+26 26.5 Trillion 5.65e+26 94.1 Trillion 10 Trillion 1.75e+28 292.0 Trillion 8.55e+28 1425.5 Trillion"
  },
  {
    "id": "b0003",
    "kind": "other",
    "source": "demo-20260101-a2",
    "category": "author-corner",
    "text": "Demo Author\\(\\ast\\)"
  },
  {
    "id": "b0002",
    "kind": "other",
    "source": "demo-20260101-a1",
    "category": "author-corner",
    "text": "Sample Writer1\\(\\ast\\)"
  },
  {
    "id": "b0002",
    "kind": "other",
    "source": "demo-20260101-a1",
    "category": "front-matter",
    "text": "Demo Lab Demo University \\(\\{\\)demo,example,sample\\(\\}\\)@example.org"
  },
  {
    "id": "b0004",
    "kind": "other",
    "source": "demo-20260101-a2",
    "category": "front-matter",
    "text": "Demo Lab Demo Lab Demo Institute Demo Institute demo@example.org ada@example.org"
  },
  {
    "id": "b0003",
    "kind": "other",
    "source": "demo-20260101-a1",
    "category": "front-matter",
    "text": "Demo Lab"
  },
  {
    "id": "b0004",
    "kind": "other",
    "source": "demo-20260101-a2",
    "category": "front-matter",
    "text": "Sample Writer"
  },
  {
    "id": "b0050",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "url-residue",
    "text": "2https://example.org/demo/repo"
  },
  {
    "id": "b0245",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "category": "url-residue",
    "text": "preprint arXiv:2601.00001."
  },
  {
    "id": "b0180",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "url-residue",
    "text": "[cs.DM]."
  },
  {
    "id": "b0170",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "category": "url-residue",
    "text": "org/abs/2601.00001."
  }
];

// PT-15 synthetic counter-check: prose paragraphs from the demo batch.  The
// predicate must keep every one of them countable as prose.
export const reviseTranslatedProseSamples = [
  {
    "id": "b0013",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "text": "the demo reader keeps one summary window per note, so a reader can jump from a quotation back to the paragraph it came from."
  },
  {
    "id": "b0013",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "text": "\u2022 A pre-trained demo model can be shared and reused to build several small example readers. We keep the shared model fixed and switch tasks by swapping the two weight tables shown in Figure 1."
  },
  {
    "id": "b0025",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "text": "Finally, we note that the demo algorithm can be reused for classification tasks by treating the demo label as a target sequence of length one."
  },
  {
    "id": "b0066",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "text": "The demo reader also shows short and long examples, which include unscrambling words, performing arithmetic, and using new words after seeing them only once. We also show that the demo model can generate synthetic summaries that demo readers have difficulty distinguishing from hand-written ones."
  },
  {
    "id": "b0011",
    "kind": "caption",
    "source": "demo-20260101-a2",
    "text": "Figure 1: Synthetic sketch of the demo window sizes, drawn by the sample generator. The bars are illustrative only and no measurement was performed."
  },
  {
    "id": "b0011",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "text": "Window summaries, short-term tables and grouped recency features in particular, have been used in note readers for many years, and we keep the same notation here for consistency."
  },
  {
    "id": "b0028",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "text": "Demo Site [2%]. We include a copy of the demo site, a fictional website of questions and answers that covers a diverse set of domains, ranging from computer science to chemistry. We kept the data from the 28 largest pages, removed markup tags from the text and sorted the answers by score."
  },
  {
    "id": "b0013",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "text": "demo pre-training for note summaries. Unlike earlier demos, which use one-directional models for pre-training, the demo reader uses masked windows to build two-directional summaries. This is also in contrast to demos that concatenate independently trained left-to-right and right-to-left models."
  },
  {
    "id": "b0049",
    "kind": "paragraph",
    "source": "demo-20260101-a2",
    "text": "Finetuning Due to the difficulty of manually annotating traces and actions at scale, we consider a bootstrap approach similar to earlier demos, using 3,000 demo trajectories with correct answers generated by the demo agent to finetune smaller note readers."
  },
  {
    "id": "b0067",
    "kind": "paragraph",
    "source": "demo-20260101-a1",
    "text": "At the same time, we also find some tasks on which few-shot performance struggles, even at the scale of the demo model. This includes inference tasks like the demo dataset, and some reading comprehension datasets like the sample quiz."
  }
];

// PT-15 synthetic counter-check: short headings (including section-numbered
// headings) are prose.  "3.2 DEMO CACHE SIZES" is the demo equivalent of the
// contract example and must never be swallowed by the table/numeric rules.
export const reviseShortHeadingSamples = [
  {
    "id": "heading-numbered-caps",
    "kind": "paragraph",
    "text": "3.2 DEMO CACHE SIZES"
  },
  {
    "id": "heading-numbered-scaling",
    "kind": "paragraph",
    "text": "3.3 SCALING TO 128 WINDOWS"
  },
  {
    "id": "heading-numbered-demolm",
    "kind": "paragraph",
    "text": "3.1 DEMOLM BASE"
  },
  {
    "id": "heading-titlecase",
    "kind": "heading",
    "text": "Model Architecture"
  }
];

// PT-15 synthetic revision: body headings from the demo batch.  The heading-kind
// exemption must keep ALL-CAPS headings, colon headings and comma-separated
// title-case headings countable as prose.
export const reviseHeadingProseSamples = [
  {
    "id": "heading-caps-related-works",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "RELATED WORK"
  },
  {
    "id": "heading-caps-problem-statement",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "PROBLEM STATEMENT"
  },
  {
    "id": "heading-caps-experimental-setup",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "EXPERIMENTAL SETUP"
  },
  {
    "id": "heading-caps-our-approach",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "OUR APPROACH"
  },
  {
    "id": "heading-caps-conclusion-future",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "CONCLUSION AND FUTURE WORK"
  },
  {
    "id": "heading-caps-learning-align",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "LEARNING TO RANK AND FILTER"
  },
  {
    "id": "heading-caps-prompt-math",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "PROMPT FOR GRAPH TASKS"
  },
  {
    "id": "heading-caps-introduction",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "INTRODUCTION"
  },
  {
    "id": "heading-caps-results",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "RESULTS"
  },
  {
    "id": "heading-caps-acknowledgments",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "ACKNOWLEDGMENTS"
  },
  {
    "id": "heading-caps-encoder-decoder",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "ENCODER\u2013DECODER"
  },
  {
    "id": "heading-caps-garbled-ocr",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "DEMO READ ER: MERGING WIN DOWS + NOTES"
  },
  {
    "id": "heading-colon-indexer",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "Indexer: DemoDB"
  },
  {
    "id": "heading-colon-summarizer",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "Summarizer: TinyLM"
  },
  {
    "id": "heading-comma-language-modeling",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "Window Modeling, Cloze, and Completion Tasks"
  },
  {
    "id": "heading-comma-fairness",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "Fairness, Bias, and Representation"
  },
  {
    "id": "heading-comma-bias",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "Bias, Repetition and Redundancy"
  },
  {
    "id": "heading-comma-conclusion-limitation",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "Conclusion, Limitation, and Future Work"
  },
  {
    "id": "heading-comma-open-weights",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "Open Notes, Code, and Data"
  },
  {
    "id": "heading-model-pretraining",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "Pre-training DemoLM"
  },
  {
    "id": "heading-model-finetuning",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "Fine-tuning DemoLM"
  },
  {
    "id": "heading-version-demoset",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "DemoSet v2.0"
  },
  {
    "id": "heading-section-appendix",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "B.3.3. 800K Labeled Windows"
  },
  {
    "id": "heading-hyphen-single",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "Hyper-Parameters"
  }
];

// PT-15 synthetic counter-check: heading-kind table/label rows must stay
// extraction artefacts (abbreviation clusters, axis labels, bare dataset
// names).  "ABC DEF GHI" is the demo equivalent of the negative example.
export const reviseHeadingArtifactSamples = [
  {
    "id": "heading-artifact-abc",
    "kind": "heading",
    "source": "demo-20260101-a1",
    "text": "ABC DEF GHI"
  },
  {
    "id": "heading-artifact-xyz",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "XYZ"
  },
  {
    "id": "heading-artifact-tag",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "TAG SAME RND ABC"
  },
  {
    "id": "heading-artifact-shot",
    "kind": "heading",
    "source": "demo-20260101-a2",
    "text": "DemoLM 5-shot"
  }
];
