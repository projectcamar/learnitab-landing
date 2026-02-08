import { NextRequest, NextResponse } from 'next/server';
import clientPromise from '@/lib/mongodb';

// This route requires dynamic rendering
export const dynamic = 'force-dynamic';

// Route timeout - max 55 seconds (Vercel/Netlify limit is 60s)
export const maxDuration = 55;

// ==================== AI PROVIDER CONFIGURATION ====================
// Groq Configuration (Primary - Fast)
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_API_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = 'llama-3.1-8b-instant';

// OpenRouter Configuration (Fallback - Reliable)
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || '';
const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';

// Fallback model chain for OpenRouter
const FALLBACK_MODELS = [
  'openrouter/auto',
  'liquid/lfm-40b:free',
  'meta-llama/llama-3-8b-instruct:free',
  'google/gemma-2-9b-it:free'
];

// MongoDB Configuration
const MONGODB_URI = process.env.MONGODB_URI || '';

// ==================== RATE LIMITER ====================
class RateLimiter {
  private queue: Array<{ apiCall: () => Promise<any>; resolve: (value: any) => void; reject: (reason?: any) => void }> = [];
  private processing = false;
  private minDelay: number;
  private lastRequestTime = 0;

  constructor(maxRequestsPerMinute = 18) {
    this.minDelay = Math.ceil((60 * 1000) / maxRequestsPerMinute);
  }

  async enqueue<T>(apiCall: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.queue.push({ apiCall, resolve, reject });
      if (!this.processing) this.processQueue();
    });
  }

  private async processQueue() {
    if (this.processing || this.queue.length === 0) return;
    this.processing = true;

    while (this.queue.length > 0) {
      const item = this.queue.shift();
      if (!item) continue;

      const now = Date.now();
      const delayNeeded = Math.max(0, this.minDelay - (now - this.lastRequestTime));
      if (delayNeeded > 0) await new Promise(r => setTimeout(r, delayNeeded));

      try {
        const result = await item.apiCall();
        this.lastRequestTime = Date.now();
        item.resolve(result);
      } catch (error) {
        item.reject(error);
      }
    }
    this.processing = false;
  }
}

const rateLimiter = new RateLimiter(18);

// ==================== AI API CALLS ====================
async function callGroq(messages: any[], options: { max_tokens?: number; temperature?: number } = {}): Promise<string> {
  return rateLimiter.enqueue(async () => {
    const response = await fetch(GROQ_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${GROQ_API_KEY}` },
      body: JSON.stringify({ model: GROQ_MODEL, messages, max_tokens: options.max_tokens || 2000, temperature: options.temperature || 0.7, stream: false })
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(`Groq API error: ${response.status} ${errData.error?.message || response.statusText}`);
    }
    const data = await response.json();
    return data.choices?.[0]?.message?.content || '';
  });
}

async function callOpenRouter(messages: any[], model: string, options: { max_tokens?: number; temperature?: number } = {}): Promise<string> {
  return rateLimiter.enqueue(async () => {
    const response = await fetch(OPENROUTER_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${OPENROUTER_API_KEY}`, 'HTTP-Referer': 'https://learnitab.com', 'X-Title': 'Learnitab AI Jobs' },
      body: JSON.stringify({ model, messages, max_tokens: options.max_tokens || 2000, temperature: options.temperature || 0.7 })
    });
    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      throw new Error(`OpenRouter API error: ${response.status} ${errData.error?.message || response.statusText}`);
    }
    const data = await response.json();
    return data.choices?.[0]?.message?.content || '';
  });
}

async function generateAIResponse(messages: any[], options: { max_tokens?: number; temperature?: number } = {}): Promise<{ text: string; model: string }> {
  try {
    console.log('🚀 Trying Groq (llama-3.1-8b-instant)...');
    const text = await callGroq(messages, options);
    if (text) { console.log('✅ Groq succeeded'); return { text, model: 'groq' }; }
    throw new Error('Empty response from Groq');
  } catch (groqError: any) {
    console.warn('⚠️ Groq failed:', groqError.message);
    for (const model of FALLBACK_MODELS) {
      try {
        const modelName = model.includes('auto') ? 'auto' : model.split('/')[1]?.split(':')[0] || model;
        console.log(`🔄 Trying OpenRouter fallback: ${modelName}...`);
        const text = await callOpenRouter(messages, model, options);
        if (text) { console.log(`✅ OpenRouter (${modelName}) succeeded`); return { text, model: modelName }; }
      } catch (orError: any) { console.warn(`⚠️ OpenRouter (${model}) failed:`, orError.message); }
    }
    throw new Error('All AI services unavailable. Please try again later.');
  }
}

// ==================== BATCHING & CACHING STRATEGY ====================
// In-memory cache untuk jobs dengan TTL (Time To Live)
// Ini akan mengurangi fetch dari 5 APIs setiap request
interface JobsCache {
  data: any[];
  timestamp: number;
  expiresAt: number;
}

let jobsCache: JobsCache | null = null;
let mentorsCache: JobsCache | null = null; // Reuse interface
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes cache
const CACHE_STALE_WHILE_REVALIDATE = 10 * 60 * 1000; // 10 minutes stale-while-revalidate

// Flag untuk prevent multiple simultaneous fetches (batching)
let fetchInProgress = false;
let mentorsFetchInProgress = false;
let fetchPromise: Promise<any[]> | null = null;
let mentorsFetchPromise: Promise<any[]> | null = null;

// ==================== CIRCUIT BREAKER PATTERN ====================
// Prevents cascading failures by tracking API errors and temporarily disabling failing APIs
interface CircuitBreakerState {
  failures: number;
  lastFailureTime: number;
  isOpen: boolean; // true = circuit open (API disabled temporarily)
}

const circuitBreakers: Map<string, CircuitBreakerState> = new Map();
const CIRCUIT_BREAKER_THRESHOLD = 3; // Open circuit after 3 consecutive failures
const CIRCUIT_BREAKER_TIMEOUT = 60000; // Try again after 60 seconds
const CIRCUIT_BREAKER_RESET_SUCCESS_COUNT = 2; // Reset after 2 successful calls

function checkCircuitBreaker(apiName: string): boolean {
  const state = circuitBreakers.get(apiName);
  if (!state) return true; // No state = circuit closed, allow request

  if (state.isOpen) {
    const timeSinceLastFailure = Date.now() - state.lastFailureTime;
    if (timeSinceLastFailure > CIRCUIT_BREAKER_TIMEOUT) {
      console.log(`🔄 Circuit breaker for ${apiName} attempting reset (timeout reached)`);
      state.isOpen = false;
      state.failures = 0;
      return true;
    }
    console.log(`⚠️ Circuit breaker OPEN for ${apiName} (${Math.floor((CIRCUIT_BREAKER_TIMEOUT - timeSinceLastFailure) / 1000)}s remaining)`);
    return false;
  }

  return true;
}

function recordCircuitBreakerSuccess(apiName: string) {
  const state = circuitBreakers.get(apiName);
  if (state && state.failures > 0) {
    state.failures = Math.max(0, state.failures - 1);
    console.log(`✅ ${apiName} success - circuit breaker failures: ${state.failures}`);
    if (state.failures === 0) {
      circuitBreakers.delete(apiName);
    }
  }
}

function recordCircuitBreakerFailure(apiName: string) {
  let state = circuitBreakers.get(apiName);
  if (!state) {
    state = { failures: 0, lastFailureTime: 0, isOpen: false };
    circuitBreakers.set(apiName, state);
  }

  state.failures++;
  state.lastFailureTime = Date.now();

  if (state.failures >= CIRCUIT_BREAKER_THRESHOLD) {
    state.isOpen = true;
    console.error(`🔴 Circuit breaker OPENED for ${apiName} after ${state.failures} failures`);
  } else {
    console.warn(`⚠️ ${apiName} failure ${state.failures}/${CIRCUIT_BREAKER_THRESHOLD}`);
  }
}

// ==================== TIMEOUT UTILITIES ====================
// Helper function to add timeout to fetch requests
function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs: number = 10000): Promise<Response> {
  return Promise.race([
    fetch(url, options),
    new Promise<Response>((_, reject) =>
      setTimeout(() => reject(new Error(`Request timeout after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);
}

// Helper function to add timeout to any async operation
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, operation: string = 'Operation'): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${operation} timeout after ${timeoutMs}ms`)), timeoutMs)
    )
  ]);
}

// ==================== JOB API FETCHING WITH TIMEOUTS ====================
// Job API fetching functions with circuit breaker
async function fetchRemotiveJobs() {
  const apiName = 'Remotive';
  if (!checkCircuitBreaker(apiName)) {
    console.log(`⏭️ Skipping ${apiName} (circuit breaker open)`);
    return [];
  }

  try {
    const response = await fetchWithTimeout('https://remotive.com/api/remote-jobs', {}, 8000);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const jobs = data.jobs.map((job: any) => ({
      id: job.id.toString(),
      title: job.title,
      company: job.company_name,
      location: job.candidate_required_location || 'Remote',
      type: job.job_type || 'Full Time',
      description: job.description,
      url: job.url,
      source: 'Remotive',
      salary: job.salary || 'Not specified',
      logo: job.company_logo,
      date: job.publication_date
    }));
    recordCircuitBreakerSuccess(apiName);
    return jobs;
  } catch (error) {
    console.error('Error fetching Remotive jobs:', error);
    recordCircuitBreakerFailure(apiName);
    return [];
  }
}

async function fetchJobicyJobs() {
  const apiName = 'Jobicy';
  if (!checkCircuitBreaker(apiName)) {
    console.log(`⏭️ Skipping ${apiName} (circuit breaker open)`);
    return [];
  }

  try {
    const response = await fetchWithTimeout('https://jobicy.com/api/v2/remote-jobs?count=50', {}, 8000);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const jobs = data.jobs.map((job: any) => ({
      id: job.id,
      title: job.jobTitle,
      company: job.companyName,
      location: job.jobGeo,
      type: job.jobType,
      description: job.jobDescription,
      url: job.url,
      source: 'Jobicy',
      salary: job.annualSalaryMin && job.annualSalaryMax
        ? `${job.salaryCurrency || '$'}${job.annualSalaryMin}-${job.annualSalaryMax}`
        : 'Not specified',
      logo: job.companyLogo,
      date: job.pubDate
    }));
    recordCircuitBreakerSuccess(apiName);
    return jobs;
  } catch (error) {
    console.error('Error fetching Jobicy jobs:', error);
    recordCircuitBreakerFailure(apiName);
    return [];
  }
}

async function fetchArbeitnowJobs() {
  const apiName = 'Arbeitnow';
  if (!checkCircuitBreaker(apiName)) {
    console.log(`⏭️ Skipping ${apiName} (circuit breaker open)`);
    return [];
  }

  try {
    const response = await fetchWithTimeout('https://www.arbeitnow.com/api/job-board-api', {}, 8000);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const jobs = data.data.map((job: any) => ({
      id: job.slug,
      title: job.title,
      company: job.company_name,
      location: job.location,
      type: job.job_types.join(', '),
      description: job.description,
      url: job.url,
      source: 'Arbeitnow',
      salary: 'Not specified',
      tags: job.tags,
      date: new Date(job.created_at * 1000).toISOString()
    }));
    recordCircuitBreakerSuccess(apiName);
    return jobs;
  } catch (error) {
    console.error('Error fetching Arbeitnow jobs:', error);
    recordCircuitBreakerFailure(apiName);
    return [];
  }
}

async function fetchRemoteOKJobs() {
  const apiName = 'RemoteOK';
  if (!checkCircuitBreaker(apiName)) {
    console.log(`⏭️ Skipping ${apiName} (circuit breaker open)`);
    return [];
  }

  try {
    const response = await fetchWithTimeout('https://remoteok.com/api?limit=100', {
      headers: {
        'User-Agent': 'Learnitab (https://learnitab.com)'
      }
    }, 8000);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const jobs = data.slice(1); // Skip metadata

    const mappedJobs = jobs.map((job: any) => ({
      id: job.id,
      title: job.position,
      company: job.company,
      location: job.location || 'Remote',
      type: 'Remote',
      description: job.description,
      url: job.url,
      source: 'RemoteOK',
      salary: job.salary_min && job.salary_max
        ? `$${job.salary_min}-${job.salary_max}`
        : 'Not specified',
      logo: job.company_logo,
      tags: job.tags,
      date: job.date
    }));
    recordCircuitBreakerSuccess(apiName);
    return mappedJobs;
  } catch (error) {
    console.error('Error fetching RemoteOK jobs:', error);
    recordCircuitBreakerFailure(apiName);
    return [];
  }
}

async function fetchWeb3Jobs() {
  const apiName = 'Web3.career';
  if (!checkCircuitBreaker(apiName)) {
    console.log(`⏭️ Skipping ${apiName} (circuit breaker open)`);
    return [];
  }

  try {
    const response = await fetchWithTimeout('https://web3.career/api/v1/jobs', {}, 8000);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    const jobs = data.jobs?.map((job: any) => ({
      id: job.id,
      title: job.title,
      company: job.company_name,
      location: job.location || 'Remote',
      type: job.employment_type || 'Full Time',
      description: job.description,
      url: job.url,
      source: 'Web3.career',
      salary: job.salary_range || 'Not specified',
      logo: job.company_logo,
      date: job.published_at
    })) || [];
    recordCircuitBreakerSuccess(apiName);
    return jobs;
  } catch (error) {
    console.error('Error fetching Web3 jobs:', error);
    recordCircuitBreakerFailure(apiName);
    return [];
  }
}

async function getAllJobs() {
  console.log('Fetching jobs from all sources...');

  const [remotive, jobicy, arbeitnow, remoteok, web3] = await Promise.all([
    fetchRemotiveJobs(),
    fetchJobicyJobs(),
    fetchArbeitnowJobs(),
    fetchRemoteOKJobs(),
    fetchWeb3Jobs()
  ]);

  const allJobs = [...remotive, ...jobicy, ...arbeitnow, ...remoteok, ...web3];

  console.log(`Fetched ${allJobs.length} jobs total:`);
  console.log(`- Remotive: ${remotive.length}`);
  console.log(`- Jobicy: ${jobicy.length}`);
  console.log(`- Arbeitnow: ${arbeitnow.length}`);
  console.log(`- RemoteOK: ${remoteok.length}`);
  console.log(`- Web3: ${web3.length}`);

  return allJobs;
}

// ==================== BATCHED & CACHED JOB FETCHING ====================
// This function implements batching and caching to avoid fetching from APIs on every request
async function getCachedJobsWithBatching(): Promise<any[]> {
  const now = Date.now();

  // 1. CHECK CACHE: If cache is fresh, return immediately
  if (jobsCache && now < jobsCache.expiresAt) {
    console.log(`✅ Cache HIT - Using cached jobs (age: ${Math.floor((now - jobsCache.timestamp) / 1000)}s)`);
    return jobsCache.data;
  }

  // 2. STALE-WHILE-REVALIDATE: If cache is stale but within revalidate window
  if (jobsCache && now < jobsCache.timestamp + CACHE_STALE_WHILE_REVALIDATE) {
    console.log(`⚠️ Cache STALE - Returning stale data while revalidating in background`);

    // Return stale data immediately
    const staleData = jobsCache.data;

    // Trigger background revalidation (fire-and-forget)
    if (!fetchInProgress) {
      fetchInProgress = true;
      getAllJobs()
        .then(freshJobs => {
          jobsCache = {
            data: freshJobs,
            timestamp: Date.now(),
            expiresAt: Date.now() + CACHE_TTL
          };
          console.log(`✅ Background revalidation completed - Cache updated with ${freshJobs.length} jobs`);
        })
        .catch(err => console.error('Background revalidation failed:', err))
        .finally(() => {
          fetchInProgress = false;
          fetchPromise = null;
        });
    }

    return staleData;
  }

  // 3. BATCHING: If fetch is already in progress, wait for it
  if (fetchInProgress && fetchPromise) {
    console.log(`⏳ Fetch in progress - Batching request (waiting for existing fetch)`);
    return fetchPromise;
  }

  // 4. CACHE MISS: Fetch fresh data
  console.log(`❌ Cache MISS - Fetching fresh jobs from all APIs`);
  fetchInProgress = true;
  fetchPromise = getAllJobs()
    .then(jobs => {
      jobsCache = {
        data: jobs,
        timestamp: Date.now(),
        expiresAt: Date.now() + CACHE_TTL
      };
      console.log(`✅ Cache updated with ${jobs.length} jobs (TTL: ${CACHE_TTL / 1000}s)`);
      return jobs;
    })
    .finally(() => {
      fetchInProgress = false;
      fetchPromise = null;
    });

  return fetchPromise;
}

// Fetch mentors from MongoDB
async function getAllMentors(): Promise<any[]> {
  try {
    if (!clientPromise) {
      console.warn('❌ MongoDB clientPromise is null');
      return [];
    }
    const client = await clientPromise;
    const db = client.db(process.env.MONGODB_DB_NAME as string);

    const mentors = await db.collection('mentors').find({}).toArray();
    console.log(`✅ Fetched ${mentors.length} mentors from DB`);

    return mentors.map((m: any) => ({
      _id: m._id,
      title: m.title,
      company: m.company || m.labels?.Organization || '',
      location: m.location || 'Remote',
      image: m.image,
      linkedin: m.linkedin,
      instagram: m.instagram,
      experience: m.experience,
      education: m.education,
      labels: m.labels,
      category: 'mentors',
      source: 'Learnitab'
    }));
  } catch (err) {
    console.error('❌ Error fetching mentors from DB:', err);
    return [];
  }
}

async function getCachedMentorsWithBatching(): Promise<any[]> {
  const now = Date.now();
  if (mentorsCache && now < mentorsCache.expiresAt) return mentorsCache.data;

  if (mentorsCache && now < mentorsCache.timestamp + CACHE_STALE_WHILE_REVALIDATE) {
    if (!mentorsFetchInProgress) {
      mentorsFetchInProgress = true;
      getAllMentors().then(fresh => {
        mentorsCache = { data: fresh, timestamp: Date.now(), expiresAt: Date.now() + CACHE_TTL };
      }).finally(() => { mentorsFetchInProgress = false; });
    }
    return mentorsCache.data;
  }

  if (mentorsFetchInProgress && mentorsFetchPromise) return mentorsFetchPromise;

  mentorsFetchInProgress = true;
  mentorsFetchPromise = getAllMentors()
    .then(mentors => {
      mentorsCache = { data: mentors, timestamp: Date.now(), expiresAt: Date.now() + CACHE_TTL };
      return mentors;
    })
    .finally(() => {
      mentorsFetchInProgress = false;
      mentorsFetchPromise = null;
    });

  return mentorsFetchPromise;
}

// RAG: Filter and rank items based on relevance to user query
function filterRelevantData(items: any[], userQuery: string, limit: number = 20): any[] {
  const queryLower = userQuery.toLowerCase();
  const keywords = queryLower
    .replace(/[^\w\s]/g, ' ')
    .split(/\s+/)
    .filter(word => word.length > 2 && !['the', 'and', 'for', 'are', 'with', 'looking', 'need', 'want', 'show', 'find', 'get'].includes(word));

  const scoredItems = items.map(item => {
    let score = 0;
    const titleLower = (item.title || '').toLowerCase();
    const descLower = (item.description || item.body || '').toLowerCase().substring(0, 500);
    const companyLower = (item.company || '').toLowerCase();

    // Keywords matching
    keywords.forEach(keyword => {
      if (titleLower.includes(keyword)) score += 10;
      if (companyLower.includes(keyword)) score += 5;
      if (descLower.includes(keyword)) score += 3;
    });

    // Specific logic for jobs
    if (item.category !== 'mentors') {
      const tagsLower = (item.tags || []).join(' ').toLowerCase();
      keywords.forEach(k => { if (tagsLower.includes(k)) score += 4; });
    } else {
      // Specific logic for mentors (topics, organization)
      const topics = (item.labels?.['Mentoring Topic'] || []).join(' ').toLowerCase();
      keywords.forEach(k => { if (topics.includes(k)) score += 6; });
    }

    return { ...item, relevanceScore: score };
  });

  const topItems = scoredItems
    .filter(item => item.relevanceScore > 0)
    .sort((a, b) => b.relevanceScore - a.relevanceScore)
    .slice(0, limit);

  if (topItems.length < 5 && items.length > 0) {
    const remaining = scoredItems
      .filter(item => !topItems.includes(item))
      .slice(0, 10);
    return [...topItems, ...remaining];
  }

  return topItems;
}

export async function POST(request: NextRequest) {
  try {
    // Parse request with error handling for large payloads
    let body;
    try {
      body = await request.json();
    } catch (parseError: any) {
      console.error('Failed to parse request body:', parseError);
      return NextResponse.json(
        {
          error: 'Invalid request format',
          errorType: 'invalid_request',
          message: 'Unable to parse your request. If your message is very long, try a shorter one.'
        },
        { status: 400 }
      );
    }

    const { message, conversationHistory, allJobs: providedJobs } = body;

    // Validate required fields
    if (!message || typeof message !== 'string') {
      return NextResponse.json(
        {
          error: 'Message is required',
          errorType: 'invalid_request',
          message: 'Please provide a valid message.'
        },
        { status: 400 }
      );
    }

    // AI is now configured with hardcoded keys - no environment variable check needed

    // Use provided jobs from client if available, otherwise fetch from APIs WITH BATCHING & CACHING
    let allJobs = [];
    let allMentors = [];
    try {
      [allJobs, allMentors] = await Promise.all([
        providedJobs && providedJobs.length > 0 ? Promise.resolve(providedJobs) : getCachedJobsWithBatching(),
        getCachedMentorsWithBatching()
      ]);
    } catch (fetchError) {
      console.error('Error fetching data:', fetchError);
    }

    // Filter relevant data
    const relevantJobs = filterRelevantData(allJobs, message, 15);
    const relevantMentors = filterRelevantData(allMentors, message, 10);

    // Prepare summaries
    const jobsSummary = relevantJobs.map((j: any) => ({
      title: j.title, company: j.company, location: j.location, type: j.type, source: j.source, salary: j.salary, url: j.url
    }));

    const mentorsSummary = relevantMentors.map((m: any) => ({
      name: m.title,
      organization: m.company,
      field: m.labels?.Field,
      topics: m.labels?.['Mentoring Topic'] ? m.labels['Mentoring Topic'].join(', ') : ''
    }));

    // Prepare messages for OpenAI
    const messages: any[] = [
      {
        role: 'system',
        content: `You are an AI assistant for Learnitab, helping users find remote jobs and expert mentors.

**CAPABILITIES:**
1. Recommend remote jobs (from Remotive, RemoteOK, Jobicy, etc.)
2. Recommend professional mentors for career guidance.

**FORMATTING RULES:**
Use **bold** for key info and bullet points for lists.

**JOB CARDS:**
Wrap job recommendations in [JOB_CARD] tags:
[JOB_CARD]
Title: [Title]
Company: [Company]
Location: [Location]
Type: [Type]
Salary: [Salary]
Source: [Source]
Apply: [URL]
[/JOB_CARD]

**MENTOR CARDS:**
Wrap mentor recommendations in [MENTOR_CARD] tags:
[MENTOR_CARD]
Name: [Name]
Organization: [Organization]
Field: [Field]
Topics: [Topics]
[/MENTOR_CARD]

**CONTEXT:**
Jobs matching query: ${JSON.stringify(jobsSummary)}
Mentors matching query: ${JSON.stringify(mentorsSummary)}

Always provide a brief explanation of why you recommended these specific items.`
      },
      ...conversationHistory.map((msg: any) => ({
        role: msg.role,
        content: msg.content
      })),
      {
        role: 'user',
        content: message
      }
    ];

    // Call AI with Groq + OpenRouter fallback chain
    let aiResponse;
    try {
      const aiResult = await withTimeout(
        generateAIResponse(messages, { max_tokens: 2000, temperature: 0.7 }),
        35000,
        'AI API call'
      );
      aiResponse = aiResult.text;
      console.log(`✅ AI response generated using: ${aiResult.model}`);

      if (!aiResponse) {
        throw new Error('Empty response from AI');
      }
    } catch (aiError: any) {
      console.error('AI API error:', aiError);

      if (aiError.message?.includes('timeout')) {
        return NextResponse.json(
          { error: 'Request timeout', errorType: 'timeout', message: 'The AI service took too long. Please try again.' },
          { status: 504 }
        );
      }

      return NextResponse.json(
        { error: 'AI service error', errorType: 'ai_error', message: aiError.message || 'AI assistant error. Please try again.' },
        { status: 500 }
      );
    }

    // Parse job cards
    const jobCards = [];
    const jobRegex = /\[JOB_CARD\]([\s\S]*?)\[\/JOB_CARD\]/g;
    let jobMatch;
    while ((jobMatch = jobRegex.exec(aiResponse || '')) !== null) {
      const content = jobMatch[1];
      // Strip markdown bold ** from title/company for matching
      let title = content.match(/Title:\s*(.+?)\n/)?.[1]?.trim() || '';
      let company = content.match(/Company:\s*(.+?)\n/)?.[1]?.trim() || '';

      title = title.replace(/\*\*/g, '');
      company = company.replace(/\*\*/g, '');

      console.log(`🔍 Matching Job - Parsed: "${title}" at "${company}"`);

      const actual = relevantJobs.find(j => {
        const matchTitle = j.title.toLowerCase().includes(title.toLowerCase()) || title.toLowerCase().includes(j.title.toLowerCase());
        const matchCompany = j.company.toLowerCase().includes(company.toLowerCase()) || company.toLowerCase().includes(j.company.toLowerCase());
        return matchTitle && matchCompany;
      });

      if (actual) {
        console.log(`✅ Found match: ${actual.title}`);
        jobCards.push(actual);
      } else {
        console.log(`❌ No match found in relevantJobs for title: "${title}", company: "${company}"`);
      }
    }

    // Parse mentor cards
    const mentorCards = [];
    const mentorRegex = /\[MENTOR_CARD\]([\s\S]*?)\[\/MENTOR_CARD\]/g;
    let mentorMatch;
    while ((mentorMatch = mentorRegex.exec(aiResponse || '')) !== null) {
      const content = mentorMatch[1];
      let name = content.match(/Name:\s*(.+?)\n/)?.[1]?.trim() || '';
      let org = content.match(/Organization:\s*(.+?)\n/)?.[1]?.trim() || '';

      name = name.replace(/\*\*/g, '');
      org = org.replace(/\*\*/g, '');

      const actual = relevantMentors.find(m =>
        m.title.toLowerCase().includes(name.toLowerCase()) &&
        m.company.toLowerCase().includes(org.toLowerCase())
      );
      if (actual) mentorCards.push(actual);
    }

    return NextResponse.json({
      message: aiResponse,
      jobCards: jobCards,
      mentorCards: mentorCards,
      totalJobsAvailable: allJobs.length,
      relevantJobsCount: relevantJobs.length,
      totalMentorsAvailable: allMentors.length
    });

  } catch (error: any) {
    console.error('Error in AI Jobs API:', error);

    // Determine error type
    let errorType = 'unknown_error';
    let errorMessage = 'An unexpected error occurred. Please try again.';

    if (error.message?.includes('JSON')) {
      errorType = 'invalid_request';
      errorMessage = 'Invalid request format. Please try again.';
    } else if (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED') {
      errorType = 'network_error';
      errorMessage = 'Network connection error. Please check your internet connection.';
    }

    return NextResponse.json(
      {
        error: error.message || 'Failed to process request',
        errorType: errorType,
        message: errorMessage,
        details: error.stack
      },
      { status: 500 }
    );
  }
}

// GET endpoint to fetch all available jobs WITH BATCHING & CACHING
// Also serves as health check endpoint
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const healthCheck = searchParams.get('health') === 'true';

  // Health check mode - return system status
  if (healthCheck) {
    const circuitBreakerStatus = Array.from(circuitBreakers.entries()).map(([api, state]) => ({
      api,
      status: state.isOpen ? 'OPEN (disabled)' : 'CLOSED (active)',
      failures: state.failures,
      lastFailure: state.lastFailureTime ? new Date(state.lastFailureTime).toISOString() : null
    }));

    return NextResponse.json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      cache: jobsCache ? {
        hasData: true,
        jobCount: jobsCache.data.length,
        age: Math.floor((Date.now() - jobsCache.timestamp) / 1000),
        expiresIn: Math.floor((jobsCache.expiresAt - Date.now()) / 1000),
        isStale: Date.now() > jobsCache.expiresAt
      } : {
        hasData: false
      },
      circuitBreakers: circuitBreakerStatus.length > 0 ? circuitBreakerStatus : 'All APIs healthy',
      aiProvider: 'Groq + OpenRouter (fallback)',
      groqConfigured: !!GROQ_API_KEY,
      openrouterConfigured: !!OPENROUTER_API_KEY
    });
  }

  // Regular GET - fetch jobs
  try {
    const allJobs = await getCachedJobsWithBatching();

    const response = NextResponse.json({
      jobs: allJobs,
      totalCount: allJobs.length,
      sources: ['Remotive', 'Jobicy', 'Arbeitnow', 'RemoteOK', 'Web3.career'],
      cached: jobsCache ? {
        age: Math.floor((Date.now() - jobsCache.timestamp) / 1000),
        expiresIn: Math.floor((jobsCache.expiresAt - Date.now()) / 1000)
      } : null
    });

    // Add cache headers for client-side caching
    response.headers.set('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
    response.headers.set('CDN-Cache-Control', 'public, s-maxage=300');
    response.headers.set('Vercel-CDN-Cache-Control', 'public, s-maxage=300');

    return response;
  } catch (error: any) {
    console.error('Error fetching jobs:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to fetch jobs' },
      { status: 500 }
    );
  }
}
