import React, { useEffect, useRef, useState } from "react";
import { useAuth } from "../contexts/AuthContext";
import { useLanguage } from "../contexts/LanguageContext";
import HistoryModal from "./HistoryModal";
import { useNavigate } from "react-router-dom";
import { useOpenReportCount } from "../hooks/useOpenReportCount";
import { ReportCountBadge } from "./ExamReportsModal";

const UserMenu: React.FC<{ isExamManagementPage?: boolean }> = ({
  isExamManagementPage = false,
}) => {
  const { user, token, isAuthenticated, isLoading, notice, retryRestore, login, logout } = useAuth();
  const { t } = useLanguage();
  const navigate = useNavigate();
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [isHistoryModalOpen, setIsHistoryModalOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  // Open reports on the user's own exams, shown next to the Manage Exams item.
  const openReportCount = useOpenReportCount(isAuthenticated ? token : null);

  // Close menu when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setIsMenuOpen(false);
      }
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, []);

  // Close menu on escape key
  useEffect(() => {
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsMenuOpen(false);
      }
    };

    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("keydown", handleEscape);
    };
  }, []);

  const sessionNotice = notice && (
    <div role="status" className="max-w-xs text-xs text-gray-600 dark:text-gray-300">
      {t(notice)}
      {notice === 'sessionRestoreFailed' && (
        <button type="button" className="ml-2 underline" onClick={retryRestore}>{t('retrySession')}</button>
      )}
      {notice === 'sessionLogoutFailed' && (
        <button type="button" className="ml-2 underline" onClick={logout}>{t('retrySession')}</button>
      )}
    </div>
  );

  if (isLoading) {
    return (
      <div className="flex items-center space-x-2">
        <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-indigo-600"></div>
        <span className="text-sm text-gray-600 dark:text-gray-400">
          {t("loading")}
        </span>
      </div>
    );
  }

  if (!isAuthenticated || !user) {
    return (
      <div>
        {sessionNotice}
        <button
          onClick={login}
          className="flex items-center space-x-2 px-4 py-2 bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 rounded-lg shadow-sm hover:shadow-md hover:bg-gray-50 dark:hover:bg-gray-700 transition-all duration-200 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800"
        >
          <svg className="w-5 h-5" viewBox="0 0 24 24">
            <path
              fill="#4285F4"
              d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
            />
            <path
              fill="#34A853"
              d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
            />
            <path
              fill="#FBBC05"
              d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
            />
            <path
              fill="#EA4335"
              d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
            />
          </svg>
          <span className="hidden sm:inline text-sm font-medium text-gray-700 dark:text-gray-300">
            {t("loginWithGoogle")}
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className="relative" ref={menuRef}>
      {sessionNotice}
      {/* User Avatar Button */}
      <button
        onClick={() => setIsMenuOpen(!isMenuOpen)}
        className="flex items-center space-x-2 md:space-x-3 p-1 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors duration-200 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 dark:focus:ring-offset-gray-800"
        aria-label="User menu"
        aria-expanded={isMenuOpen}
        aria-haspopup="true"
      >
        {/* Avatar */}
        <div className="relative">
          {user.picture ? (
            // Use Google profile picture if available
            <img
              src={user.picture}
              alt={user.name}
              className="w-6 h-6 md:w-8 md:h-8 rounded-full shadow-lg object-cover"
            />
          ) : (
            // Fallback to initials
            <div className="w-6 h-6 md:w-8 md:h-8 bg-gradient-to-br from-indigo-500 to-purple-600 rounded-full flex items-center justify-center shadow-lg">
              <span className="text-white text-sm md:text-lg font-semibold">
                {user && user.name ? user.name.charAt(0).toUpperCase() : ""}
              </span>
            </div>
          )}
          {/* Online indicator */}
          <div className="absolute -bottom-0.5 -right-0.5 md:-bottom-1 md:-right-1 w-3 h-3 md:w-4 md:h-4 bg-green-500 border-2 border-white dark:border-gray-800 rounded-full"></div>
        </div>

        {/* User Info - Hidden on mobile */}
        <div className="hidden md:block text-left">
          <p className="text-sm font-semibold text-gray-900 dark:text-white truncate max-w-32">
            {user && user.name ? user.name : ""}
          </p>
        </div>

        {/* Dropdown Arrow */}
        <svg
          className={`w-4 h-4 text-gray-400 transition-transform duration-200 ${
            isMenuOpen ? "rotate-180" : ""
          }`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
            d="M19 9l-7 7-7-7"
          />
        </svg>
      </button>

      {/* Dropdown Menu */}
      {isMenuOpen && (
        <div className="absolute right-0 mt-2 w-64 md:w-72 bg-white dark:bg-gray-800 rounded-lg shadow-xl border border-gray-200 dark:border-gray-700 z-50">
          {/* Menu Header */}
          <div className="px-4 py-3 border-b border-gray-200 dark:border-gray-700">
            <div className="flex items-center space-x-3">
              {user.picture ? (
                // Use Google profile picture if available
                <img
                  src={user.picture}
                  alt={user.name}
                  className="w-6 h-6 md:w-8 md:h-8 rounded-full shadow-lg object-cover"
                />
              ) : (
                // Fallback to initials
                <div className="w-12 h-12 bg-gradient-to-br from-indigo-500 to-purple-600 rounded-full flex items-center justify-center shadow-lg">
                  <span className="text-white text-xl font-semibold">
                    {user && user.name ? user.name.charAt(0).toUpperCase() : ""}
                  </span>
                </div>
              )}
              <div className="flex-1 min-w-0">
                <p className="text-sm font-semibold text-gray-900 dark:text-white truncate">
                  {user && user.name ? user.name : ""}
                </p>
                <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                  {user && user.email ? user.email : ""}
                </p>
              </div>
            </div>
          </div>

          {/* Menu Items */}
          <div className="py-2">
            {/* History Button */}
            {!isExamManagementPage && (
              <>
                <button
                  onClick={() => {
                    setIsMenuOpen(false);
                    setIsHistoryModalOpen(true);
                  }}
                  className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors duration-150 flex items-center space-x-2"
                >
                  <svg
                    className="w-4 h-4"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth={2}
                      d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"
                    />
                  </svg>
                  <span>{t("viewHistory")}</span>
                </button>
                <div className="border-t border-gray-200 dark:border-gray-700 my-1"></div>
              </>
            )}
            {/* Create Exam Button */}
            {!isExamManagementPage && (
              <>
                <button
                  onClick={() => {
                    setIsMenuOpen(false);
                    navigate("/create-exam");
                  }}
                  className="w-full px-4 py-2 text-left text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors duration-150 flex items-center space-x-2"
                >
                  <span>🛠</span>
                  <span className="flex-1">{t("manageExams")}</span>
                  {openReportCount > 0 && <ReportCountBadge count={openReportCount} label={t("openReports")} />}
                </button>

                <div className="border-t border-gray-200 dark:border-gray-700 my-1"></div>
              </>
            )}
            {/* Logout Button */}
            <button
              onClick={() => {
                setIsMenuOpen(false);
                logout();
                navigate('/', { replace: true });
              }}
              className="w-full px-4 py-2 text-left text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors duration-150 flex items-center space-x-2"
            >
              <svg
                className="w-4 h-4"
                fill="none"
                stroke="currentColor"
                viewBox="0 0 24 24"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"
                />
              </svg>
              <span>{t("logout")}</span>
            </button>
          </div>
        </div>
      )}

      {/* History Modal */}
      <HistoryModal
        isOpen={isHistoryModalOpen}
        onClose={() => setIsHistoryModalOpen(false)}
      />
    </div>
  );
};

export default UserMenu;
