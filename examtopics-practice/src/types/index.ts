export interface Question {
  _id?: string;
  examId?: string;
  title?: string;
  topic_number?: number;
  question_number: number;
  answers: Record<string, string>;
  suggested_answer: string;
  answer?: string;
  link?: string;
  multiple_choice: boolean;
  question_text: string;
  question_images?: string[];
  answer_images?: string[];
}

export interface Exam {
  code: string; // Uniquely identifies the exam
  _id?: string;
  name: string | {
    en: string;
    vi: string;
    ja: string;
  };
  slug?: string;
  description: string | {
    en: string;
    vi: string;
    ja: string;
  };
  questionCount: number;
  file?: string;
  category: string;
  difficulty: 'Beginner' | 'Intermediate' | 'Advanced' | string;
  estimatedTime: string | number;
  tags: string[];
  isPublished?: boolean;
  createdBy?: string;
  // Open question reports; only present in the owner's own exam list.
  openReportCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface UserAnswer {
  topicNumber: number;
  questionNumber: number;
  selectedAnswers: string[];
  isCorrect: boolean;
  answeredAt: Date;
}

export interface UserProgress {
  examId: string;
  answers: Record<string, UserAnswer>; // Key format: "topicNumber-questionNumber"
  markedForTraining: string[]; // Changed from number[] to string[] with format "topicNumber-questionNumber"
  currentTopic: number;
  currentQuestion: number;
  isRandomized: boolean;
}

export type FilterType = 'all' | 'answered' | 'unanswered' | 'correct' | 'incorrect' | 'training';

export interface FilterState {
  type: FilterType;
  showCorrect: boolean;
  showIncorrect: boolean;
  selectedTopic: number | 'all'; // 'all' means show all topics, number means specific topic
}

export type ExamSummary = Pick<Exam, 'code' | 'name'>;

export interface HistoryEntry {
  _id: string;
  examId: string;
  exam?: ExamSummary;
  progress: Record<string, any>;
  markedForTraining: string[];
  score: {
    totalQuestions: number;
    correctAnswers: number;
    accuracy: number;
  };
  answeredCount: number;
  submittedAt: string;
}

// Types for API responses
export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
  message?: string;
}

export interface ProgressData {
  examId: string;
  answers: Record<string, any>;
  markedForTraining: string[]; // Changed to string[] to match UserProgress
  currentTopic?: number;
  currentQuestion: number;
  isRandomized: boolean;
  lastUpdated: string;
}

export interface AllProgressData {
  progress: Record<string, ProgressData>;
}

export interface HistoryData {
  history: HistoryEntry[];
}

export interface CompletedExamsData {
  exams: ExamSummary[];
}
export interface DailyTrackingData {
  dailyProgress: { date: string; count: number }[];
}

export interface StatsData {
  stats: {
    totalQuestions: number;
    answeredQuestions: number;
    correctAnswers: number;
    accuracy: number;
    markedForTraining: number;
  }
}

export interface ReportData {
  topicNumber: number;
  questionNumber: number;
  examId: string;
  reason: string;
  comment: string;
}

export type ExamReportStatus = 'open' | 'resolved';

// Owner view of a question report. Reporters other than the owner stay anonymous.
export interface ExamReport {
  id: string;
  topicNumber: number;
  questionNumber: number;
  reason: string;
  comment: string;
  status: ExamReportStatus;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  reportedByOwner: boolean;
}

export interface ExamReportPage {
  reports: ExamReport[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

export interface AuthSession extends UserData {
  token: string;
  idleExpiresAt: number;
  absoluteExpiresAt: number;
}

export interface UserData {
  user: User;
}

export interface User {
  id: string;
  email: string;
  name: string;
  picture?: string; // Google profile picture URL
}
