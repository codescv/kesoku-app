package dev.kesoku.app;

import android.content.Context;
import android.graphics.Rect;
import android.util.AttributeSet;
import android.view.ActionMode;
import android.view.Menu;
import android.view.MenuItem;
import android.view.View;
import com.getcapacitor.CapacitorWebView;

/**
 * Custom {@link CapacitorWebView} that intercepts {@link ActionMode} callbacks (including
 * {@link ActionMode#TYPE_FLOATING} selection menus started by Chromium WebView) so the OS
 * floating edit toolbar can be suppressed on chat messages while preserving draggable selection
 * handles and leaving editable inputs untouched.
 */
public class KesokuWebView extends CapacitorWebView {
    private volatile boolean systemMenuSuppressed = false;
    private ActionMode activeActionMode = null;

    public KesokuWebView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    /**
     * Suppress or restore the OS floating text-selection menu while keeping selection handles
     * active. Safe to call from any thread.
     */
    public void setSystemMenuSuppressed(boolean suppressed) {
        boolean changed = this.systemMenuSuppressed != suppressed;
        this.systemMenuSuppressed = suppressed;
        if (changed || suppressed) {
            post(() -> {
                ActionMode mode = activeActionMode;
                if (mode != null) {
                    mode.invalidate();
                }
            });
        }
    }

    public boolean isSystemMenuSuppressed() {
        return systemMenuSuppressed;
    }

    void onHostActionModeStarted(ActionMode mode) {
        if (mode != null) {
            activeActionMode = mode;
            if (systemMenuSuppressed) {
                mode.invalidate();
            }
        }
    }

    void onHostActionModeFinished(ActionMode mode) {
        if (activeActionMode == mode) {
            activeActionMode = null;
        }
    }

    @Override
    public ActionMode startActionMode(ActionMode.Callback callback, int type) {
        ActionMode mode = super.startActionMode(wrapCallback(callback), type);
        if (mode != null) {
            activeActionMode = mode;
        }
        return mode;
    }

    @Override
    public ActionMode startActionMode(ActionMode.Callback callback) {
        ActionMode mode = super.startActionMode(wrapCallback(callback));
        if (mode != null) {
            activeActionMode = mode;
        }
        return mode;
    }

    @Override
    public ActionMode startActionModeForChild(View originalView, ActionMode.Callback callback, int type) {
        ActionMode mode = super.startActionModeForChild(originalView, wrapCallback(callback), type);
        if (mode != null) {
            activeActionMode = mode;
        }
        return mode;
    }

    @Override
    public ActionMode startActionModeForChild(View originalView, ActionMode.Callback callback) {
        ActionMode mode = super.startActionModeForChild(originalView, wrapCallback(callback));
        if (mode != null) {
            activeActionMode = mode;
        }
        return mode;
    }

    private ActionMode.Callback wrapCallback(ActionMode.Callback callback) {
        if (callback == null
            || callback instanceof SuppressibleCallback
            || callback instanceof SuppressibleCallback2) {
            return callback;
        }
        if (callback instanceof ActionMode.Callback2) {
            return new SuppressibleCallback2((ActionMode.Callback2) callback);
        }
        return new SuppressibleCallback(callback);
    }

    private final class SuppressibleCallback implements ActionMode.Callback {
        private final ActionMode.Callback delegate;

        SuppressibleCallback(ActionMode.Callback delegate) {
            this.delegate = delegate;
        }

        @Override
        public boolean onCreateActionMode(ActionMode mode, Menu menu) {
            activeActionMode = mode;
            boolean created = delegate.onCreateActionMode(mode, menu);
            if (systemMenuSuppressed) {
                menu.clear();
            }
            return created;
        }

        @Override
        public boolean onPrepareActionMode(ActionMode mode, Menu menu) {
            activeActionMode = mode;
            boolean prepared = delegate.onPrepareActionMode(mode, menu);
            if (systemMenuSuppressed) {
                menu.clear();
                return true;
            }
            return prepared;
        }

        @Override
        public boolean onActionItemClicked(ActionMode mode, MenuItem item) {
            if (systemMenuSuppressed) {
                return true;
            }
            return delegate.onActionItemClicked(mode, item);
        }

        @Override
        public void onDestroyActionMode(ActionMode mode) {
            if (activeActionMode == mode) {
                activeActionMode = null;
            }
            delegate.onDestroyActionMode(mode);
        }
    }

    private final class SuppressibleCallback2 extends ActionMode.Callback2 {
        private final ActionMode.Callback2 delegate;

        SuppressibleCallback2(ActionMode.Callback2 delegate) {
            this.delegate = delegate;
        }

        @Override
        public boolean onCreateActionMode(ActionMode mode, Menu menu) {
            activeActionMode = mode;
            boolean created = delegate.onCreateActionMode(mode, menu);
            if (systemMenuSuppressed) {
                menu.clear();
            }
            return created;
        }

        @Override
        public boolean onPrepareActionMode(ActionMode mode, Menu menu) {
            activeActionMode = mode;
            boolean prepared = delegate.onPrepareActionMode(mode, menu);
            if (systemMenuSuppressed) {
                menu.clear();
                return true;
            }
            return prepared;
        }

        @Override
        public boolean onActionItemClicked(ActionMode mode, MenuItem item) {
            if (systemMenuSuppressed) {
                return true;
            }
            return delegate.onActionItemClicked(mode, item);
        }

        @Override
        public void onDestroyActionMode(ActionMode mode) {
            if (activeActionMode == mode) {
                activeActionMode = null;
            }
            delegate.onDestroyActionMode(mode);
        }

        @Override
        public void onGetContentRect(ActionMode mode, View view, Rect outRect) {
            delegate.onGetContentRect(mode, view, outRect);
        }
    }
}
