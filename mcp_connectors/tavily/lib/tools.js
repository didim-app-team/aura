'use strict';

/**
 * MCP 도구 정의 — agent-builder tavily 서버와 같은 이름(하이픈 포함)·입력 필드·enum.
 * 기존 agent 지시문이 그대로 동작하도록 이름과 필드는 바꾸지 않는다.
 */

const DEPTHS = ['basic', 'advanced'];
const TOPICS = ['general', 'news'];
const TIME_RANGES = ['day', 'week', 'month', 'year', 'd', 'w', 'm', 'y'];
const FORMATS = ['markdown', 'text'];
const CATEGORIES = ['Careers', 'Blog', 'Documentation', 'About', 'Pricing', 'Community', 'Developers', 'Contact', 'Media'];

// prettier-ignore
const COUNTRIES = [
  'afghanistan', 'albania', 'algeria', 'andorra', 'angola', 'argentina', 'armenia', 'australia',
  'austria', 'azerbaijan', 'bahamas', 'bahrain', 'bangladesh', 'barbados', 'belarus', 'belgium',
  'belize', 'benin', 'bhutan', 'bolivia', 'bosnia and herzegovina', 'botswana', 'brazil',
  'brunei', 'bulgaria', 'burkina faso', 'burundi', 'cambodia', 'cameroon', 'canada', 'cape verde',
  'central african republic', 'chad', 'chile', 'china', 'colombia', 'comoros', 'congo',
  'costa rica', 'croatia', 'cuba', 'cyprus', 'czech republic', 'denmark', 'djibouti',
  'dominican republic', 'ecuador', 'egypt', 'el salvador', 'equatorial guinea', 'eritrea', 'estonia',
  'ethiopia', 'fiji', 'finland', 'france', 'gabon', 'gambia', 'georgia', 'germany', 'ghana', 'greece',
  'guatemala', 'guinea', 'haiti', 'honduras', 'hungary', 'iceland', 'india', 'indonesia', 'iran',
  'iraq', 'ireland', 'israel', 'italy', 'jamaica', 'japan', 'jordan', 'kazakhstan', 'kenya', 'kuwait',
  'kyrgyzstan', 'latvia', 'lebanon', 'lesotho', 'liberia', 'libya', 'liechtenstein', 'lithuania',
  'luxembourg', 'madagascar', 'malawi', 'malaysia', 'maldives', 'mali', 'malta', 'mauritania',
  'mauritius', 'mexico', 'moldova', 'monaco', 'mongolia', 'montenegro', 'morocco', 'mozambique',
  'myanmar', 'namibia', 'nepal', 'netherlands', 'new zealand', 'nicaragua', 'niger', 'nigeria',
  'north korea', 'north macedonia', 'norway', 'oman', 'pakistan', 'panama', 'papua new guinea',
  'paraguay', 'peru', 'philippines', 'poland', 'portugal', 'qatar', 'romania', 'russia', 'rwanda',
  'saudi arabia', 'senegal', 'serbia', 'singapore', 'slovakia', 'slovenia', 'somalia', 'south africa',
  'south korea', 'south sudan', 'spain', 'sri lanka', 'sudan', 'sweden', 'switzerland', 'syria',
  'taiwan', 'tajikistan', 'tanzania', 'thailand', 'togo', 'trinidad and tobago', 'tunisia', 'turkey',
  'turkmenistan', 'uganda', 'ukraine', 'united arab emirates', 'united kingdom', 'united states',
  'uruguay', 'uzbekistan', 'venezuela', 'vietnam', 'yemen', 'zambia', 'zimbabwe',
];

const STR_ARRAY = (description) => ({ type: 'array', items: { type: 'string' }, description });

/** crawl · map 공통 필드 */
const SITE_PROPS = {
  max_depth: {
    type: 'integer',
    minimum: 1,
    default: 1,
    description: 'Max depth of the crawl. Defines how far from the base URL the crawler can explore.',
  },
  max_breadth: {
    type: 'integer',
    minimum: 1,
    default: 20,
    description: 'Max number of links to follow per level of the tree (i.e., per page)',
  },
  limit: {
    type: 'integer',
    minimum: 1,
    default: 50,
    description: 'Total number of links the crawler will process before stopping',
  },
  instructions: { type: 'string', description: 'Natural language instructions for the crawler' },
  select_paths: STR_ARRAY('Regex patterns to select only URLs with specific path patterns (e.g., /docs/.*, /api/v1.*)'),
  select_domains: STR_ARRAY(
    'Regex patterns to select crawling to specific domains or subdomains (e.g., ^docs\\.example\\.com$)',
  ),
  allow_external: {
    type: 'boolean',
    default: false,
    description: 'Whether to allow following links that go to external domains',
  },
  categories: {
    type: 'array',
    items: { type: 'string', enum: CATEGORIES },
    description: 'Filter URLs using predefined categories like documentation, blog, api, etc',
  },
};

const TOOLS = [
  {
    name: 'tavily-search',
    description:
      "A powerful web search tool that provides comprehensive, real-time results using Tavily's AI search engine. " +
      'Returns relevant web content with customizable parameters for result count, content type, and domain filtering. ' +
      'Ideal for gathering current information, news, and detailed web content analysis.',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: "User's query to search relevant documents from the web" },
        search_depth: {
          type: 'string',
          enum: DEPTHS,
          description:
            "The depth of the search. 'basic' is faster; 'advanced' is slower but more comprehensive. Default: bundle setting.",
        },
        topic: {
          type: 'string',
          enum: TOPICS,
          default: 'general',
          description: 'The category of the search. Forced to general when country is set.',
        },
        days: {
          type: 'number',
          description:
            "Number of days back from today to include. Only used with topic 'news'; ignored when start_date/end_date is set.",
        },
        time_range: {
          type: 'string',
          enum: TIME_RANGES,
          description: "Time range back from today to include. Works for both 'general' and 'news'.",
        },
        start_date: { type: 'string', description: 'Return results after this date (YYYY-MM-DD).' },
        end_date: { type: 'string', description: 'Return results before this date (YYYY-MM-DD).' },
        max_results: {
          type: 'number',
          minimum: 1,
          maximum: 20,
          description: 'The maximum number of search results to return. Default: bundle setting.',
        },
        include_answer: {
          type: 'boolean',
          default: false,
          description: 'Include a short LLM-generated answer to the query',
        },
        include_images: { type: 'boolean', default: false, description: 'Include a list of query-related images' },
        include_image_descriptions: {
          type: 'boolean',
          default: false,
          description: 'Include query-related images and their descriptions',
        },
        include_raw_content: {
          type: 'boolean',
          default: false,
          description: 'Include the cleaned and parsed HTML content of each search result (truncated)',
        },
        include_domains: STR_ARRAY(
          'A list of domains to specifically include; if the user asks to search on specific sites set this to the domain of the site',
        ),
        exclude_domains: STR_ARRAY('List of domains to specifically exclude'),
        country: {
          type: 'string',
          enum: COUNTRIES,
          description:
            'Boost results from a specific country. Lowercase plain English with spaces (e.g. "south korea"). Only with topic general.',
        },
        include_favicon: { type: 'boolean', default: false, description: 'Include the favicon URL for each result' },
      },
    },
  },
  {
    name: 'tavily-extract',
    description:
      'A powerful web content extraction tool that retrieves and processes raw content from specified URLs, ' +
      'ideal for data collection, content analysis, and research tasks.',
    inputSchema: {
      type: 'object',
      required: ['urls'],
      properties: {
        urls: STR_ARRAY('List of URLs to extract content from'),
        extract_depth: {
          type: 'string',
          enum: DEPTHS,
          description: "'basic' or 'advanced'. Use 'advanced' for LinkedIn URLs or when explicitly asked. Default: bundle setting.",
        },
        include_images: { type: 'boolean', default: false, description: 'Include images extracted from the URLs' },
        format: {
          type: 'string',
          enum: FORMATS,
          default: 'markdown',
          description: 'Format of the extracted content. text returns plain text and may increase latency.',
        },
        include_favicon: { type: 'boolean', default: false, description: 'Include the favicon URL for each result' },
      },
    },
  },
  {
    name: 'tavily-crawl',
    description:
      'A powerful web crawler that initiates a structured web crawl starting from a specified base URL. ' +
      'The crawler expands from that point like a tree, following internal links across pages.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'The root URL to begin the crawl' },
        ...SITE_PROPS,
        extract_depth: {
          type: 'string',
          enum: DEPTHS,
          description:
            'Advanced extraction retrieves more data, including tables and embedded content, but may increase latency. Default: bundle setting.',
        },
        format: { type: 'string', enum: FORMATS, default: 'markdown', description: 'The format of the extracted web page content.' },
        include_favicon: { type: 'boolean', default: false, description: 'Include the favicon URL for each result' },
      },
    },
  },
  {
    name: 'tavily-map',
    description: 'A powerful web mapping tool that creates a structured map of website URLs.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'The root URL to begin the mapping' },
        ...SITE_PROPS,
      },
    },
  },
];

module.exports = { TOOLS, DEPTHS, TOPICS, TIME_RANGES, FORMATS, CATEGORIES, COUNTRIES };
