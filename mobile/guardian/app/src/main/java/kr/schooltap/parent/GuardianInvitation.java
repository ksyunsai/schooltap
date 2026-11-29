package kr.schooltap.parent;

import java.util.Locale;

final class GuardianInvitation {
    private GuardianInvitation() {}

    /** Keep legacy invitations case sensitive. */
    static String normalize(String input) {
        if (input == null) return null;
        String value = input.trim();
        if (value.matches("[A-Za-z0-9_-]{43}")) return value;
        String symbols = value.replaceAll("[\\s-]", "");
        if (symbols.matches("(?i)[A-HJKMNP-Z2-9]{4}")) return symbols.toUpperCase(Locale.ROOT);
        if (!symbols.matches("(?i)[A-HJKMNP-Z2-9]{8}")) return null;
        symbols = symbols.toUpperCase(Locale.ROOT);
        return symbols.substring(0, 4) + "-" + symbols.substring(4);
    }
}
