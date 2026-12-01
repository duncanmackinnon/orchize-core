import type {
  CapabilityDomainId,
  CapabilityRequirement,
  TaskSpec,
  TaskType
} from "@orchize/contracts";

interface KeywordRealm {
  domain: CapabilityDomainId;
  pattern: RegExp;
  weight: number;
  rationale: string;
}

const KEYWORD_REALMS: KeywordRealm[] = [
  {
    domain: "biology",
    pattern:
      /\b(biology|biological|biochemistry|bioinformatics|genetics?|genomics?|proteomics?|transcriptomics?|single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|rna[- ]?seq|anndata|scanpy|seurat|cellular|molecular biology|plasmids?|dna sequences?|rna sequences?|protein sequences?|clinical trials?|lab(?:oratory)? protocols?)\b/i,
    weight: 1.5,
    rationale: "The prompt contains biology-specific subject matter."
  },
  {
    domain: "biology:molecular_cloning",
    pattern:
      /\b(molecular cloning|plasmids?|primer design|restriction enzymes?|gibson assembly|golden gate assembly|vector construction)\b/i,
    weight: 1.65,
    rationale:
      "The prompt requires molecular-cloning or construct-design capability."
  },
  {
    domain: "biology:sequence_analysis",
    pattern:
      /\b(dna sequences?|rna sequences?|protein sequences?|sequence alignment|fasta|fastq|variant calling|genomic sequence|amino acid sequence)\b/i,
    weight: 1.65,
    rationale:
      "The prompt requires biological sequence analysis."
  },
  {
    domain: "biology:bioinformatics",
    pattern:
      /\b(bioinformatics|computational biology|transcriptomics?|single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|rna[- ]?seq|anndata|scanpy|seurat|bioconductor)\b/i,
    weight: 1.7,
    rationale:
      "The prompt requires executable bioinformatics or biological data analysis."
  },
  {
    domain: "biology:single_cell_analysis",
    pattern:
      /\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|single[- ]nucleus|anndata|scanpy|seurat|10x chromium|bd rhapsody|parse bio(?:sciences)?|mission bio|tapestri)\b/i,
    weight: 1.85,
    rationale:
      "The prompt requires measured single-cell analysis capability."
  },
  {
    domain: "biology:single_cell_quality_control",
    pattern:
      /(?:\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|anndata|scanpy|seurat)\b.{0,100}\b(?:quality control|\bqc\b|mitochondrial percentage|doublet detection|filter cells?)\b)|(?:\b(?:quality control|\bqc\b|mitochondrial percentage|doublet detection|filter cells?)\b.{0,100}\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|anndata|scanpy|seurat)\b)/i,
    weight: 1.75,
    rationale:
      "The prompt requires single-cell quality-control decisions."
  },
  {
    domain: "biology:single_cell_normalization",
    pattern:
      /(?:\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|anndata|scanpy|seurat)\b.{0,100}\b(?:normali[sz](?:e|ation)|log1p|library[- ]size correction)\b)|(?:\b(?:normali[sz](?:e|ation)|log1p|library[- ]size correction)\b.{0,100}\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|anndata|scanpy|seurat)\b)/i,
    weight: 1.7,
    rationale:
      "The prompt requires single-cell normalization capability."
  },
  {
    domain: "biology:single_cell_dimensionality_reduction",
    pattern:
      /(?:\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|anndata|scanpy|seurat)\b.{0,100}\b(?:pca|umap|t[- ]?sne|dimensionality reduction)\b)|(?:\b(?:pca|umap|t[- ]?sne|dimensionality reduction)\b.{0,100}\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|anndata|scanpy|seurat)\b)/i,
    weight: 1.7,
    rationale:
      "The prompt requires dimensionality reduction over single-cell data."
  },
  {
    domain: "biology:single_cell_clustering",
    pattern:
      /(?:\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|anndata|scanpy|seurat)\b.{0,100}\b(?:cluster(?:ing|s)?|leiden|louvain)\b)|(?:\b(?:cluster(?:ing|s)?|leiden|louvain)\b.{0,100}\b(single[- ]cell|scrna[- ]?seq|snrna[- ]?seq|anndata|scanpy|seurat)\b)/i,
    weight: 1.75,
    rationale:
      "The prompt requires clustering single-cell observations."
  },
  {
    domain: "biology:cell_typing",
    pattern:
      /\b(cell typ(?:e|ing)|cell[- ]type annotation|annotate (?:the )?cell (?:types?|clusters?)|marker[- ]gene annotation|identify (?:the )?cell populations?)\b/i,
    weight: 1.8,
    rationale:
      "The prompt requires context-sensitive cell-type annotation."
  },
  {
    domain: "biology:differential_expression",
    pattern:
      /\b(differential (?:gene )?expression|differentially expressed genes?|\bdegs?\b|pseudobulk|marker[- ]gene testing)\b/i,
    weight: 1.8,
    rationale:
      "The prompt requires differential-expression analysis."
  },
  {
    domain: "biology:literature_qa",
    pattern:
      /\b(biology literature|biomedical literature|life[- ]science papers?|molecular biology papers?|experimental paper)\b/i,
    weight: 1.55,
    rationale:
      "The prompt requires evidence-grounded biology literature work."
  },
  {
    domain: "biology:figure_understanding",
    pattern:
      /\b(biological figure|scientific figure|experimental figure|western blot|microscopy panel|dose[- ]response plot)\b/i,
    weight: 1.55,
    rationale:
      "The prompt requires understanding scientific figures."
  },
  {
    domain: "biology:clinical_trials",
    pattern:
      /\b(clinical trials?|trial protocol|trial eligibility|clinicaltrials\.gov|randomi[sz]ed controlled trial)\b/i,
    weight: 1.6,
    rationale:
      "The prompt requires clinical-trial evidence or protocol reasoning."
  },
  {
    domain: "biology:patent_qa",
    pattern:
      /\b(biotech patent|biotechnology patent|life[- ]science patent|pharmaceutical patent|biological patent)\b/i,
    weight: 1.45,
    rationale:
      "The prompt requires extracting scientific evidence from patent material."
  },
  {
    domain: "medicine",
    pattern:
      /\b(medicine|medical|clinical|patient|diagnos(?:is|tic)|treatment|pharmacology|healthcare|physician|nursing|radiology|pathology)\b/i,
    weight: 1.7,
    rationale: "The prompt contains medical or clinical subject matter."
  },
  {
    domain: "medicine:clinical_tool_use",
    pattern:
      /^(?=[\s\S]*\b(?:medicine|medical|clinical|patient|healthcare|radiology|pathology)\b)(?=[\s\S]*\b(?:tool[- ]use|tool calls?|clinical tools?|medical agents?|ocr|image description|region attribute|web search|google search|calculator)\b)/i,
    weight: 1.9,
    rationale:
      "The task requires measured clinical tool selection and execution rather than medical recall alone."
  },
  {
    domain: "medicine:clinical_tool_selection",
    pattern:
      /^(?=[\s\S]*\b(?:medicine|medical|clinical|patient|healthcare)\b)(?=[\s\S]*\b(?:select|choose|route|decide|plan)\b.{0,60}\b(?:tool|ocr|search|calculator)\b)/i,
    weight: 1.75,
    rationale: "The task requires choosing the correct tool in a clinical workflow."
  },
  {
    domain: "medicine:clinical_tool_protocol",
    pattern:
      /^(?=[\s\S]*\b(?:medicine|medical|clinical|patient|healthcare)\b)(?=[\s\S]*\b(?:tool protocol|interaction trajectory|follow (?:the )?(?:clinical )?protocol|protocol[- ]compliant tool|ordered tool steps?)\b)/i,
    weight: 1.8,
    rationale:
      "The task requires protocol-compliant clinical tool interaction."
  },
  {
    domain: "medicine:clinical_tool_arguments",
    pattern:
      /^(?=[\s\S]*\b(?:medicine|medical|clinical|patient|healthcare)\b)(?=[\s\S]*\b(?:tool (?:arguments?|parameters?|inputs?)|valid arguments?|call (?:the )?tool correctly)\b)/i,
    weight: 1.7,
    rationale:
      "The task requires constructing valid arguments for a clinical tool call."
  },
  {
    domain: "medicine:multimodal",
    pattern:
      /^(?=[\s\S]*\b(?:medicine|medical|clinical|patient|radiology|pathology|healthcare)\b)(?=[\s\S]*\b(?:multimodal|medical images?|clinical images?|x[- ]?rays?|ct scans?|mri|ultrasound|histology|pathology slides?|scanned reports?|ocr|visual findings?)\b)/i,
    weight: 1.85,
    rationale:
      "The task requires integrating visual or scanned evidence with clinical context."
  },
  {
    domain: "medicine:clinical_faithfulness",
    pattern:
      /^(?=[\s\S]*\b(?:medicine|medical|clinical|patient|healthcare)\b)(?=[\s\S]*\b(?:faithful(?:ness)?|evidence[- ]grounded|grounded in (?:the )?evidence|hallucinations?|unsupported claims?|clinical evidence)\b)/i,
    weight: 1.8,
    rationale:
      "The task explicitly requires clinically faithful, evidence-grounded output."
  },
  {
    domain: "medicine:ehr",
    pattern:
      /\b(ehr|electronic health records?|patient records?|medical records?|clinical records?|health records?)\b/i,
    weight: 1.65,
    rationale: "The task requires working with an electronic health record."
  },
  {
    domain: "medicine:clinical_documentation",
    pattern:
      /\b(clinical documentation|clinical note|progress note|discharge summar(?:y|ies)|soap note|medical documentation|physician note)\b/i,
    weight: 1.65,
    rationale: "The task requires producing or reviewing clinical documentation."
  },
  {
    domain: "medicine:clinical_reasoning",
    pattern:
      /\b(clinical reasoning|differential diagnos(?:is|es)|diagnos(?:is|tic)|treatment plan|clinical decision|patient assessment)\b/i,
    weight: 1.7,
    rationale: "The task requires clinical reasoning rather than general medical recall."
  },
  {
    domain: "medicine:safety",
    pattern:
      /\b(medication safety|patient safety|drug safety|adverse drug|drug interaction|contraindication|dosage safety|clinical safety)\b/i,
    weight: 1.75,
    rationale: "The task requires safety-sensitive medical judgment."
  },
  {
    domain: "medicine:error_detection",
    pattern:
      /\b(medication errors?|medical errors?|clinical errors?|detect (?:an? )?(?:medical|clinical|medication) error|unsafe prescription)\b/i,
    weight: 1.65,
    rationale: "The task requires detecting errors in clinical information."
  },
  {
    domain: "medicine:clinical_calculation",
    pattern:
      /\b(clinical calculation|medical calculation|risk score|dosage calculation|dose calculation|creatinine clearance|bmi calculation)\b/i,
    weight: 1.6,
    rationale: "The task requires an exact clinical calculation."
  },
  {
    domain: "medicine:care_coordination",
    pattern:
      /\b(care coordination|care transition|referral|handoff|hospice eligibility|discharge planning)\b/i,
    weight: 1.5,
    rationale: "The task requires a care-coordination workflow."
  },
  {
    domain: "medicine:mental_health",
    pattern:
      /\b(mental health|psychiatr(?:y|ic)|psychotherapy|depression|anxiety|adhd|suicide risk)\b/i,
    weight: 1.55,
    rationale: "The task requires mental-health-specific capability."
  },
  {
    domain: "physics",
    pattern:
      /\b(physics|quantum|relativity|thermodynamics|mechanics|electromagnetism|particle physics|astrophysics)\b/i,
    weight: 1.5,
    rationale: "The prompt contains physics-specific subject matter."
  },
  {
    domain: "chemistry",
    pattern:
      /\b(chemistry|chemical|organic chemistry|inorganic chemistry|stoichiometry|molecule|molecular structure)\b/i,
    weight: 1.5,
    rationale: "The prompt contains chemistry-specific subject matter."
  },
  {
    domain: "mathematics",
    pattern:
      /\b(mathematics?|algebra|calculus|geometry|statistics?|probability|number theory|linear algebra|differential equation)\b/i,
    weight: 1.35,
    rationale: "The prompt requires mathematical capability."
  },
  {
    domain: "scientific_reproduction",
    pattern:
      /\b(reproduce (?:a |the )?(?:published )?(?:paper|study|experiment|result)|computational reproducibility|run (?:the |its )?(?:paper|study|research) code|replicate (?:a |the )?(?:scientific|published) result)\b/i,
    weight: 1.65,
    rationale:
      "The prompt requires executable reproduction of published research."
  },
  {
    domain: "scientific_coding",
    pattern:
      /\b(scientific (?:programming|coding|software)|research (?:code|coding|software)|numerical simulation|computational (?:science|research|physics|biology|chemistry|mechanics)|implement (?:a |the )?(?:scientific|numerical) (?:model|simulation|method))\b/i,
    weight: 1.55,
    rationale:
      "The prompt requires code that implements or evaluates a scientific method."
  },
  {
    domain: "law",
    pattern:
      /\b(legal|law|lawyer|attorney|contract clause|statute|regulation|case law|litigation|compliance)\b/i,
    weight: 1.5,
    rationale: "The prompt contains legal subject matter."
  },
  {
    domain: "business:workflow_automation",
    pattern:
      /\b(automate (?:this |the )?(?:business )?workflow|workflow automation|cross[- ]app(?:lication)? workflow|saas workflow|business process automation|move (?:the |this )?(?:record|data|ticket|lead) (?:between|across)|update .{0,30} and (?:then )?(?:notify|send|create|update))\b/i,
    weight: 1.7,
    rationale:
      "The task requires executable automation across business applications."
  },
  {
    domain: "enterprise_workflows",
    pattern:
      /\b(enterprise workflow|business workflow|cross[- ]app(?:lication)?|saas apps?|crm|erp|ticketing system|helpdesk|app integrations?)\b/i,
    weight: 1.45,
    rationale:
      "The prompt requires a stateful workflow across enterprise applications."
  },
  {
    domain: "policy_adherence",
    pattern:
      /\b(guardrails?|business rules?|company policy|approval policy|compliance rules?|must not|do not (?:change|delete|send|share)|without violating|permission rules?)\b/i,
    weight: 1.35,
    rationale:
      "The workflow must complete objectives without violating explicit policy."
  },
  {
    domain: "business:hr",
    pattern:
      /\b(human resources|\bhr\b|recruit(?:ing|ment)|candidate pipeline|employee onboarding|payroll|time off|leave request|performance review)\b/i,
    weight: 1.55,
    rationale: "The task is an HR business workflow."
  },
  {
    domain: "business:sales",
    pattern:
      /\b(sales workflow|sales pipeline|sales lead|prospect|opportunity stage|account executive|lead qualification|crm lead|salesforce (?:lead|opportunity))\b/i,
    weight: 1.55,
    rationale: "The task is a sales workflow."
  },
  {
    domain: "business:marketing",
    pattern:
      /\b(marketing workflow|marketing campaign|campaign performance|ad performance|content operations|brand monitoring|email campaign|marketing automation)\b/i,
    weight: 1.55,
    rationale: "The task is a marketing workflow."
  },
  {
    domain: "business:operations",
    pattern:
      /\b(business operations|operations workflow|vendor workflow|facility management|project tracking|procurement workflow|operational compliance)\b/i,
    weight: 1.55,
    rationale: "The task is an operations workflow."
  },
  {
    domain: "business:support",
    pattern:
      /\b(support workflow|support ticket|helpdesk|ticket routing|sla monitoring|knowledge base update|customer escalation)\b/i,
    weight: 1.55,
    rationale: "The task is a customer-support workflow."
  },
  {
    domain: "business",
    pattern:
      /\b(business strategy|unit economics|pricing model|go[- ]to[- ]market|kpi|okrs?|executive memo|board deck|quarterly forecast|operating plan)\b/i,
    weight: 1.35,
    rationale: "The prompt contains business strategy or planning subject matter."
  },
  {
    domain: "finance",
    pattern:
      /\b(finance|financial|accounting|gaap|ifrs|valuation|cash flow|balance sheet|income statement|portfolio|investment|budget variance|margin variance|revenue schedule|reconcil(?:e|iation)|ebitda|general ledger)\b/i,
    weight: 1.5,
    rationale: "The prompt contains finance-specific subject matter."
  },
  {
    domain: "spreadsheet_work",
    pattern:
      /\b(spreadsheets?|workbooks?|worksheets?|xlsx|excel|pivot tables?)\b/i,
    weight: 1.45,
    rationale: "The prompt explicitly targets spreadsheet or workbook manipulation."
  },
  {
    domain: "business:finance",
    pattern:
      /\b(accounts? payable|accounts? receivable|expense report|reimbursement|invoice workflow|bookkeeping workflow|finance workflow|financial operations)\b/i,
    weight: 1.55,
    rationale: "The task is a finance operations workflow."
  },
  {
    domain: "finance:workflow_automation",
    pattern:
      /\b(automate .{0,25}(?:invoice|expense|reimbursement|payment|bookkeeping)|invoice automation|expense automation|finance automation)\b/i,
    weight: 1.65,
    rationale: "The task requires executable finance workflow automation."
  },
  {
    domain: "finance:financial_modeling",
    pattern:
      /\b(financial model|financial modeling|valuation model|dcf|discounted cash flow|three[- ]statement model|sensitivity analysis)\b/i,
    weight: 1.7,
    rationale: "The task requires executable financial-modeling capability."
  },
  {
    domain: "finance:market_analysis",
    pattern:
      /\b(investment memo|market analysis|equity research|company analysis|investment thesis|portfolio analysis)\b/i,
    weight: 1.55,
    rationale: "The task requires market or investment analysis."
  },
  {
    domain: "economics",
    pattern:
      /\b(economics?|macroeconomic|microeconomic|inflation|monetary policy|fiscal policy|econometric)\b/i,
    weight: 1.35,
    rationale: "The prompt contains economics-specific subject matter."
  },
  {
    domain: "customer_service",
    pattern:
      /\b(customer (?:service|support)|support ticket|refund|return policy|warranty claim|exchange|shipping issue|order cancellation)\b/i,
    weight: 1.45,
    rationale:
      "The prompt requires customer-service policy reasoning and workflow execution."
  },
  {
    domain: "travel",
    pattern:
      /\b(travel|itinerary|flight booking|hotel booking|car rental|reservation|trip planning|airfare)\b/i,
    weight: 1.3,
    rationale: "The prompt requires travel-domain workflow reasoning."
  },
  {
    domain: "commerce",
    pattern:
      /\b(e-?commerce|shopping assistant|shopping cart|product search|purchase|promo code|loyalty redemption|shipping option)\b/i,
    weight: 1.2,
    rationale: "The prompt requires shopping or commerce workflow reasoning."
  },
  {
    domain: "ui_implementation",
    pattern:
      /\b(ui|ux|user interface|frontend|front-end|web design|responsive(?: layout)?|dashboard|website|web app|mobile app|component library|shadcn|tailwind|css|design system|figma)\b/i,
    weight: 1.55,
    rationale: "The prompt requires user-interface implementation capability."
  },
  {
    domain: "mobile_development",
    pattern:
      /\b(android|android studio|jetpack compose|gradle|kotlin mobile|ios|xcode|swiftui|react native|flutter|mobile (?:app|application|codebase|development|engineering))\b/i,
    weight: 1.65,
    rationale:
      "The task requires platform-specific mobile application engineering."
  },
  {
    domain: "ui:mobile",
    pattern:
      /\b(mobile (?:app|ui|interface|screen)|ios (?:app|ui|screen)|android (?:app|ui|screen)|react native|flutter)\b/i,
    weight: 1.65,
    rationale: "The task specifically requires mobile-interface implementation."
  },
  {
    domain: "ui:website",
    pattern:
      /\b(website|landing page|web page|web app|responsive web|html page)\b/i,
    weight: 1.55,
    rationale: "The requested artifact is a website or web application."
  },
  {
    domain: "ui:component",
    pattern:
      /\b(ui component|react component|vue component|svelte component|component library|shadcn|storybook)\b/i,
    weight: 1.55,
    rationale: "The task requires component-level UI implementation."
  },
  {
    domain: "ui:data_visualization",
    pattern:
      /\b(data visualization|dashboard|chart|graph|plot|analytics ui)\b/i,
    weight: 1.55,
    rationale: "The interface must communicate data visually."
  },
  {
    domain: "ui:svg",
    pattern: /\b(svg|vector graphic|vector icon|vector illustration)\b/i,
    weight: 1.45,
    rationale: "The task requires SVG or vector-interface generation."
  },
  {
    domain: "ui:3d",
    pattern: /\b(3d interface|three\.js|webgl|react three fiber)\b/i,
    weight: 1.45,
    rationale: "The task requires interactive 3D interface generation."
  },
  {
    domain: "visual_reasoning",
    pattern:
      /\b(screenshot|mockup|image-to-code|vision|visual comparison|pixel[- ]perfect)\b/i,
    weight: 1.25,
    rationale: "The task depends on understanding visual evidence."
  },
  {
    domain: "long_context",
    pattern:
      /\b(long context|entire (?:repository|document|codebase)|hundreds of (?:files|pages)|large corpus|recursive summar)\b/i,
    weight: 1.35,
    rationale: "The prompt explicitly requires long-context processing."
  },
  {
    domain: "tool_use",
    pattern:
      /\b(use tools?|tool calls?|run tests?|execute|terminal|browser|search the web|inspect files?|agentic)\b|\b(?:choose|select|call|invoke|route)\b.{0,60}\btools?\b/i,
    weight: 1.1,
    rationale: "The task requires reliable tool selection and execution."
  },
  {
    domain: "data_agent",
    pattern:
      /\b(data agent|analy[sz]e (?:data )?across (?:multiple )?(?:databases?|data sources?)|multi[- ]database|cross[- ]database|answer (?:this|the) data question|query (?:these|multiple) databases?|data integration workflow)\b/i,
    weight: 1.55,
    rationale:
      "The prompt requires an agent to execute a multi-source data workflow."
  },
  {
    domain: "database_work",
    pattern:
      /\b(database|postgres(?:ql)?|sqlite|duckdb|mongodb|sql query|database schema|relational data|etl pipeline|data warehouse)\b/i,
    weight: 1.35,
    rationale:
      "The prompt requires practical database inspection or transformation."
  }
];

const PROGRAMMING_LANGUAGES: Array<{
  id: string;
  pattern: RegExp;
}> = [
  { id: "perl", pattern: /\bperl\b|\.pl\b/i },
  { id: "python", pattern: /\bpython\b|\.py\b/i },
  { id: "typescript", pattern: /\btypescript\b|\.tsx?\b/i },
  { id: "javascript", pattern: /\bjavascript\b|\bnode(?:\.js)?\b|\.jsx?\b/i },
  { id: "rust", pattern: /\brust\b|\.rs\b/i },
  { id: "go", pattern: /\bgolang\b|\.go\b/i },
  { id: "java", pattern: /\bjava\b|\.java\b/i },
  { id: "kotlin", pattern: /\bkotlin\b|\.kt\b/i },
  { id: "swift", pattern: /\bswift\b|\.swift\b/i },
  { id: "csharp", pattern: /\bc#\b|\bcsharp\b|\.cs\b/i },
  { id: "cpp", pattern: /\bc\+\+\b|\bcpp\b|\.cc\b|\.cpp\b/i },
  { id: "c", pattern: /\bc language\b|\.c\b/i },
  { id: "ruby", pattern: /\bruby\b|\.rb\b/i },
  { id: "php", pattern: /\bphp\b|\.php\b/i },
  { id: "scala", pattern: /\bscala\b|\.scala\b/i },
  { id: "shell", pattern: /\b(?:bash|shell script|powershell)\b|\.sh\b|\.ps1\b/i },
  { id: "sql", pattern: /\bsql\b|\.sql\b/i },
  { id: "r", pattern: /\br language\b|\.r\b/i },
  { id: "lua", pattern: /\blua\b|\.lua\b/i },
  { id: "haskell", pattern: /\bhaskell\b|\.hs\b/i }
];

const SAAS_APPLICATIONS: Array<{
  id: string;
  pattern: RegExp;
}> = [
  { id: "gmail", pattern: /\bgmail\b/i },
  { id: "google-sheets", pattern: /\bgoogle sheets?\b/i },
  { id: "google-calendar", pattern: /\bgoogle calendar\b/i },
  { id: "google-drive", pattern: /\bgoogle drive\b/i },
  { id: "slack", pattern: /\bslack\b/i },
  { id: "salesforce", pattern: /\bsalesforce\b/i },
  { id: "hubspot", pattern: /\bhubspot\b/i },
  { id: "jira", pattern: /\bjira\b/i },
  { id: "asana", pattern: /\basana\b/i },
  { id: "zendesk", pattern: /\bzendesk\b/i },
  { id: "intercom", pattern: /\bintercom\b/i },
  { id: "freshdesk", pattern: /\bfreshdesk\b/i },
  { id: "quickbooks", pattern: /\bquickbooks\b/i },
  { id: "xero", pattern: /\bxero\b/i },
  { id: "docusign", pattern: /\bdocusign\b/i },
  { id: "mailchimp", pattern: /\bmailchimp\b/i },
  { id: "notion", pattern: /\bnotion\b/i },
  { id: "trello", pattern: /\btrello\b/i },
  { id: "calendly", pattern: /\bcalendly\b/i },
  { id: "airtable", pattern: /\bairtable\b/i }
];

export function inferCapabilityRequirements(
  prompt: string,
  taskType: TaskType
): CapabilityRequirement[] {
  const requirements = new Map<CapabilityDomainId, CapabilityRequirement>();
  for (const requirement of requirementsForTaskType(taskType, prompt)) {
    upsert(requirements, requirement);
  }
  for (const realm of KEYWORD_REALMS) {
    if (!realm.pattern.test(prompt)) continue;
    upsert(requirements, {
      domain: realm.domain,
      weight: realm.weight,
      rationale: realm.rationale,
      source: "prompt"
    });
  }
  for (const language of PROGRAMMING_LANGUAGES) {
    if (!language.pattern.test(prompt)) continue;
    upsert(requirements, {
      domain: `programming_language:${language.id}`,
      weight: 1.65,
      rationale: `The prompt explicitly targets ${language.id}.`,
      source: "prompt"
    });
  }
  const matchedApplications = SAAS_APPLICATIONS.filter((application) =>
    application.pattern.test(prompt)
  );
  for (const application of matchedApplications) {
    upsert(requirements, {
      domain: `saas:${application.id}`,
      weight: 1.7,
      rationale: `The prompt explicitly requires ${application.id} workflow capability.`,
      source: "prompt"
    });
    upsert(requirements, {
      domain: "tool_use",
      weight: 1.1,
      rationale: "The task requires operating a named application through tools.",
      source: "prompt"
    });
  }
  if (matchedApplications.length >= 2) {
    upsert(requirements, {
      domain: "enterprise_workflows",
      weight: 1.5,
      rationale:
        "The prompt coordinates multiple named business applications.",
      source: "prompt"
    });
    upsert(requirements, {
      domain: "business:workflow_automation",
      weight: 1.6,
      rationale:
        "The prompt requires a cross-application business workflow.",
      source: "prompt"
    });
  }
  return [...requirements.values()].sort(
    (left, right) =>
      right.weight - left.weight || left.domain.localeCompare(right.domain)
  );
}

export function capabilityRequirementsForTask(
  task: Pick<
    TaskSpec,
    "originalPrompt" | "taskType" | "capabilityRequirements"
  > & { domain?: TaskSpec["domain"] }
): CapabilityRequirement[] {
  if (task.capabilityRequirements?.length) {
    return task.capabilityRequirements;
  }
  const inferred = inferCapabilityRequirements(
    task.originalPrompt,
    task.taskType
  );
  if (
    task.domain === "finance" &&
    !inferred.some((req) => req.domain === "finance")
  ) {
    inferred.push({
      domain: "finance",
      weight: 1.35,
      rationale: "The task domain explicitly includes financial work.",
      source: "task_type"
    });
  } else if (
    task.domain === "business" &&
    !inferred.some((req) => req.domain === "business")
  ) {
    inferred.push({
      domain: "business",
      weight: 1.3,
      rationale: "The task domain explicitly includes business work.",
      source: "task_type"
    });
  }
  return inferred.sort(
    (left, right) =>
      right.weight - left.weight || left.domain.localeCompare(right.domain)
  );
}

function requirementsForTaskType(
  taskType: TaskType,
  prompt: string
): CapabilityRequirement[] {
  const taskRequirement = (
    domain: CapabilityDomainId,
    weight: number,
    rationale: string
  ): CapabilityRequirement => ({
    domain,
    weight,
    rationale,
    source: "task_type"
  });
  switch (taskType) {
    case "code_editing":
      return [
        taskRequirement("software_engineering", 1, "Code editing requires software-engineering judgment."),
        taskRequirement("code_editing", 1.3, "The requested action changes existing code.")
      ];
    case "bug_fixing":
      return [
        taskRequirement("software_engineering", 1, "Bug fixing requires repository-level engineering."),
        taskRequirement("debugging", 1.4, "The task requires locating and correcting a defect."),
        taskRequirement("tool_use", 0.8, "Verification normally requires tools.")
      ];
    case "test_repair":
      return [
        taskRequirement("software_engineering", 1, "Test repair requires repository-level engineering."),
        taskRequirement("test_repair", 1.5, "The task is evaluated through repaired tests."),
        taskRequirement("tool_use", 0.9, "The model must use test and inspection tools.")
      ];
    case "refactoring":
      return [
        taskRequirement("software_engineering", 1.2, "Refactoring requires structural code understanding."),
        taskRequirement("code_editing", 1.1, "The task changes existing code while preserving behavior.")
      ];
    case "review_judging":
      return softwareReviewPrompt(prompt)
        ? [
            taskRequirement("code_review", 1.3, "The software task requires judging correctness and risk."),
            taskRequirement("general_reasoning", 0.8, "Review requires comparative reasoning.")
          ]
        : [
            taskRequirement("general_reasoning", 0.9, "Review requires comparative reasoning."),
            taskRequirement("instruction_following", 0.7, "The review must follow its domain-specific rubric and requested format.")
          ];
    case "completion":
      return [
        taskRequirement("code_generation", 1.2, "Inline completion requires code generation.")
      ];
    case "repo_qa":
      return [
        taskRequirement("software_engineering", 1, "Repository Q&A requires codebase understanding."),
        taskRequirement("long_context", 0.8, "Answers may require evidence across files.")
      ];
    case "long_context_synthesis":
      return [
        taskRequirement("long_context", 1.5, "The task explicitly synthesizes large context."),
        taskRequirement("research", 0.7, "Synthesis requires evidence integration.")
      ];
    case "financial_analysis":
      return [
        taskRequirement("finance", 1.5, "The task requires financial analysis."),
        taskRequirement("data_analysis", 0.9, "Financial work depends on quantitative data.")
      ];
    case "business_analysis":
      return [
        taskRequirement("business", 1.4, "The task requires business-domain reasoning."),
        taskRequirement("general_reasoning", 0.7, "Business analysis requires structured reasoning.")
      ];
    case "research_synthesis":
      return [
        taskRequirement("research", 1.3, "The task requires research synthesis."),
        taskRequirement("long_context", 0.8, "Research may span multiple sources.")
      ];
    case "spreadsheet_analysis":
      return [
        taskRequirement("spreadsheet_work", 1.5, "The task requires reliable spreadsheet manipulation or analysis."),
        taskRequirement("data_analysis", 1.4, "Spreadsheet work requires structured data analysis."),
        taskRequirement("tool_use", 0.8, "Spreadsheet work benefits from executable tools.")
      ];
    case "extraction_classification":
      return [
        taskRequirement("instruction_following", 1.2, "Extraction requires precise schema adherence.")
      ];
    case "planning":
      return [
        taskRequirement("general_reasoning", 1.2, "Planning requires decomposition and trade-off reasoning.")
      ];
    case "document_work":
      return [
        taskRequirement("instruction_following", 1, "Document work requires format and constraint adherence.")
      ];
    default:
      return [
        taskRequirement("general_reasoning", 1, "The task requires general reasoning.")
      ];
  }
}

function softwareReviewPrompt(prompt: string): boolean {
  return /\b(code|source|repository|repo|pull request|pr|diff|patch|commit|function|class|method|module|package|api|test|typescript|javascript|python|rust|java|golang|c\+\+)\b/i.test(
    prompt
  );
}

function upsert(
  requirements: Map<CapabilityDomainId, CapabilityRequirement>,
  next: CapabilityRequirement
): void {
  const current = requirements.get(next.domain);
  if (!current) {
    requirements.set(next.domain, next);
    return;
  }
  requirements.set(next.domain, {
    ...current,
    weight: Math.max(current.weight, next.weight),
    rationale:
      current.rationale === next.rationale
        ? current.rationale
        : `${current.rationale} ${next.rationale}`,
    source: next.source === "prompt" ? "prompt" : current.source
  });
}
