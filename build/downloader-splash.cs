using System;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Media.Effects;
using System.Windows.Media.Imaging;
using System.Windows.Shapes;
using System.Windows.Threading;
using Forms = System.Windows.Forms;

namespace DownloaderSplash
{
    public static class Program
    {
        [STAThread]
        public static void Main(string[] args)
        {
            string doneFile = args.Length > 0 ? args[0] : "";
            int parentPid = 0;
            if (args.Length > 1) int.TryParse(args[1], out parentPid);
            string defaultDir = args.Length > 2 ? args[2] : "";
            string confirmFile = args.Length > 3 ? args[3] : "";
            string cancelFile = args.Length > 4 ? args[4] : "";

            var app = new Application();
            app.ShutdownMode = ShutdownMode.OnMainWindowClose;
            var win = new SplashWindow(doneFile, parentPid, defaultDir, confirmFile, cancelFile);
            app.Run(win);
        }
    }

    public class SplashWindow : Window
    {
        private readonly string _doneFile;
        private readonly int _parentPid;
        private readonly string _confirmFile;
        private readonly string _cancelFile;
        private readonly bool _hasConfirmStep;

        private readonly TextBlock _statusText;
        private readonly TextBox _dirBox;
        private readonly StackPanel _setupPanel;
        private readonly StackPanel _progressPanel;
        private readonly Button _closeBtn;
        private readonly Border _progressFill;
        private readonly TranslateTransform _shimmerTransform;
        private readonly DispatcherTimer _watchTimer;
        private readonly DispatcherTimer _msgTimer;
        private DateTime _installStartedAt = DateTime.UtcNow;
        private bool _installing;
        private bool _closing;
        private int _msgIndex;

        private static readonly bool IsZh =
            CultureInfo.CurrentUICulture.TwoLetterISOLanguageName.Equals("zh", StringComparison.OrdinalIgnoreCase);

        private static string T(string zh, string en) { return IsZh ? zh : en; }

        private static readonly string[] Messages = IsZh
            ? new[]
            {
                "正在解压核心运行环境…",
                "正在部署 yt-dlp / FFmpeg / Whisper 工具链…",
                "正在配置视频分析与 OCR 识别模块…",
                "即将完成，准备启动 Downloader Pro…"
            }
            : new[]
            {
                "Extracting core runtime environment…",
                "Deploying yt-dlp / FFmpeg / Whisper toolchain…",
                "Configuring video analysis and OCR modules…",
                "Almost done, launching Downloader Pro…"
            };

        public SplashWindow(
            string doneFile,
            int parentPid,
            string defaultDir,
            string confirmFile,
            string cancelFile)
        {
            _doneFile = doneFile ?? "";
            _parentPid = parentPid;
            _confirmFile = confirmFile ?? "";
            _cancelFile = cancelFile ?? "";
            _hasConfirmStep = !string.IsNullOrEmpty(_confirmFile);

            Title = T("Downloader Pro 安装", "Downloader Pro Setup");
            Width = 532;
            Height = _hasConfirmStep ? 404 : 330;
            WindowStyle = WindowStyle.None;
            AllowsTransparency = true;
            Background = Brushes.Transparent;
            ResizeMode = ResizeMode.NoResize;
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
            Topmost = true;
            ShowInTaskbar = true;
            Opacity = 0;

            var iconSource = LoadEmbeddedIcon();
            if (iconSource != null) Icon = iconSource;

            var root = new Grid { Margin = new Thickness(24) };

            // Marathon Industrial HUD Sharp Card
            var card = new Border
            {
                CornerRadius = new CornerRadius(2),
                BorderThickness = new Thickness(1),
                BorderBrush = new SolidColorBrush(Color.FromRgb(57, 70, 62)),
                Background = new LinearGradientBrush(
                    Color.FromRgb(12, 15, 14),
                    Color.FromRgb(19, 24, 22),
                    new Point(0, 0),
                    new Point(1, 1)),
                Effect = new DropShadowEffect
                {
                    Color = Colors.Black,
                    BlurRadius = 28,
                    ShadowDepth = 8,
                    Opacity = 0.72
                }
            };
            card.MouseLeftButtonDown += (s, e) =>
            {
                if (e.ChangedButton == MouseButton.Left) DragMove();
            };

            var cardGrid = new Grid();
            cardGrid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(3) });
            cardGrid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });

            // Top Marathon Acid-Chartreuse Hairline
            var topLine = new Border
            {
                Background = new LinearGradientBrush
                {
                    StartPoint = new Point(0, 0),
                    EndPoint = new Point(1, 0),
                    GradientStops = new GradientStopCollection
                    {
                        new GradientStop(Color.FromRgb(194, 229, 40), 0.0),
                        new GradientStop(Color.FromRgb(138, 166, 30), 0.6),
                        new GradientStop(Color.FromArgb(45, 194, 229, 40), 1.0)
                    }
                }
            };
            Grid.SetRow(topLine, 0);
            cardGrid.Children.Add(topLine);

            // Top-left system tag
            var sysTag = new TextBlock
            {
                Text = "SYS.INSTALL // MARATHON_HUD",
                FontFamily = new FontFamily("Consolas, Segoe UI"),
                FontSize = 9.5,
                Foreground = new SolidColorBrush(Color.FromRgb(95, 110, 100)),
                HorizontalAlignment = HorizontalAlignment.Left,
                VerticalAlignment = VerticalAlignment.Top,
                Margin = new Thickness(16, 12, 0, 0)
            };
            Grid.SetRow(sysTag, 1);

            // Close button (top-right, visible during folder selection step)
            _closeBtn = new Button
            {
                Content = "✕",
                Width = 28,
                Height = 28,
                HorizontalAlignment = HorizontalAlignment.Right,
                VerticalAlignment = VerticalAlignment.Top,
                Margin = new Thickness(0, 8, 10, 0),
                Background = Brushes.Transparent,
                BorderThickness = new Thickness(0),
                Foreground = new SolidColorBrush(Color.FromRgb(139, 150, 140)),
                FontSize = 13,
                Cursor = Cursors.Hand,
                Visibility = _hasConfirmStep ? Visibility.Visible : Visibility.Collapsed
            };
            _closeBtn.Click += (s, e) => CancelAndClose();
            Grid.SetRow(_closeBtn, 1);

            var body = new StackPanel
            {
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Stretch,
                Margin = new Thickness(34, 26, 34, 24)
            };
            Grid.SetRow(body, 1);

            // Hero icon with pulsing acid-lime aura
            var heroGrid = new Grid
            {
                Width = 88,
                Height = 88,
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(0, 0, 0, 12)
            };

            var aura = new Ellipse
            {
                Width = 84,
                Height = 84,
                Fill = new RadialGradientBrush(
                    Color.FromArgb(115, 194, 229, 40),
                    Color.FromArgb(0, 194, 229, 40)),
                Opacity = 0.42
            };
            heroGrid.Children.Add(aura);

            if (iconSource != null)
            {
                var img = new Image
                {
                    Source = iconSource,
                    Width = 64,
                    Height = 64,
                    HorizontalAlignment = HorizontalAlignment.Center,
                    VerticalAlignment = VerticalAlignment.Center
                };
                RenderOptions.SetBitmapScalingMode(img, BitmapScalingMode.HighQuality);
                heroGrid.Children.Add(img);
            }
            body.Children.Add(heroGrid);

            // Title + version pill
            var titleRow = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(0, 0, 0, 4)
            };
            titleRow.Children.Add(new TextBlock
            {
                Text = "DOWNLOADER PRO",
                FontFamily = new FontFamily("Bahnschrift, Segoe UI, Microsoft YaHei UI"),
                FontSize = 22,
                FontWeight = FontWeights.Bold,
                Foreground = new SolidColorBrush(Color.FromRgb(214, 220, 210)),
                VerticalAlignment = VerticalAlignment.Center
            });
            var badge = new Border
            {
                Margin = new Thickness(10, 2, 0, 0),
                Padding = new Thickness(7, 2, 7, 2),
                CornerRadius = new CornerRadius(1),
                Background = new SolidColorBrush(Color.FromArgb(30, 194, 229, 40)),
                BorderBrush = new SolidColorBrush(Color.FromArgb(120, 194, 229, 40)),
                BorderThickness = new Thickness(1),
                VerticalAlignment = VerticalAlignment.Center,
                Child = new TextBlock
                {
                    Text = GetVersionBadgeText(),
                    FontFamily = new FontFamily("Consolas, Segoe UI"),
                    FontSize = 10.5,
                    FontWeight = FontWeights.Bold,
                    Foreground = new SolidColorBrush(Color.FromRgb(194, 229, 40))
                }
            };
            titleRow.Children.Add(badge);
            body.Children.Add(titleRow);

            // Dynamic subtitle / status line
            _statusText = new TextBlock
            {
                Text = _hasConfirmStep
                    ? T("选择安装位置，即将为你部署 Downloader Pro 视频工作台", "Choose an install folder to deploy Downloader Pro")
                    : Messages[0],
                FontFamily = new FontFamily("Microsoft YaHei UI, Segoe UI"),
                FontSize = 12,
                Foreground = new SolidColorBrush(Color.FromRgb(139, 150, 140)),
                HorizontalAlignment = HorizontalAlignment.Center,
                Margin = new Thickness(0, 2, 0, 18)
            };
            body.Children.Add(_statusText);

            // Step 1: Dark directory chooser panel
            _setupPanel = new StackPanel
            {
                Visibility = _hasConfirmStep ? Visibility.Visible : Visibility.Collapsed
            };

            var dirLabel = new TextBlock
            {
                Text = T("INSTALL DIRECTORY // 安装位置", "INSTALL DIRECTORY"),
                FontFamily = new FontFamily("Consolas, Microsoft YaHei UI"),
                FontSize = 10.5,
                Foreground = new SolidColorBrush(Color.FromRgb(120, 134, 124)),
                Margin = new Thickness(1, 0, 0, 6)
            };
            _setupPanel.Children.Add(dirLabel);

            var dirRow = new Grid { Margin = new Thickness(0, 0, 0, 16) };
            dirRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            dirRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(8) });
            dirRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var dirBoxBorder = new Border
            {
                CornerRadius = new CornerRadius(1),
                Background = new SolidColorBrush(Color.FromRgb(11, 14, 13)),
                BorderBrush = new SolidColorBrush(Color.FromRgb(57, 70, 62)),
                BorderThickness = new Thickness(1),
                Padding = new Thickness(10, 0, 10, 0),
                Height = 36
            };
            _dirBox = new TextBox
            {
                Text = string.IsNullOrWhiteSpace(defaultDir)
                    ? System.IO.Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "Programs",
                        "DownloaderPro")
                    : defaultDir,
                Background = Brushes.Transparent,
                BorderThickness = new Thickness(0),
                Foreground = new SolidColorBrush(Color.FromRgb(230, 235, 228)),
                CaretBrush = new SolidColorBrush(Color.FromRgb(194, 229, 40)),
                FontFamily = new FontFamily("Consolas, Microsoft YaHei UI"),
                FontSize = 12,
                VerticalContentAlignment = VerticalAlignment.Center
            };
            dirBoxBorder.Child = _dirBox;
            Grid.SetColumn(dirBoxBorder, 0);
            dirRow.Children.Add(dirBoxBorder);

            var browseBtn = BuildDarkButton(T("更改…", "Browse…"), false, 36, 74);
            browseBtn.Click += (s, e) => BrowseFolder();
            Grid.SetColumn(browseBtn, 2);
            dirRow.Children.Add(browseBtn);
            _setupPanel.Children.Add(dirRow);

            var installBtn = BuildDarkButton(T("EXECUTE // 立即安装", "EXECUTE // INSTALL NOW"), true, 40, double.NaN);
            installBtn.Click += (s, e) => BeginInstall();
            _setupPanel.Children.Add(installBtn);

            body.Children.Add(_setupPanel);

            // Step 2: Shimmer progress panel
            _progressPanel = new StackPanel
            {
                Visibility = _hasConfirmStep ? Visibility.Collapsed : Visibility.Visible,
                Margin = new Thickness(0, 6, 0, 0)
            };

            var track = new Border
            {
                Height = 6,
                CornerRadius = new CornerRadius(1),
                Background = new SolidColorBrush(Color.FromRgb(27, 34, 30)),
                BorderBrush = new SolidColorBrush(Color.FromRgb(45, 56, 49)),
                BorderThickness = new Thickness(1),
                ClipToBounds = true
            };
            var trackGrid = new Grid();
            _shimmerTransform = new TranslateTransform(-160, 0);
            _progressFill = new Border
            {
                Width = 156,
                Height = 6,
                HorizontalAlignment = HorizontalAlignment.Left,
                RenderTransform = _shimmerTransform,
                Background = new LinearGradientBrush
                {
                    StartPoint = new Point(0, 0),
                    EndPoint = new Point(1, 0),
                    GradientStops = new GradientStopCollection
                    {
                        new GradientStop(Color.FromArgb(40, 194, 229, 40), 0.0),
                        new GradientStop(Color.FromRgb(194, 229, 40), 0.5),
                        new GradientStop(Color.FromRgb(138, 166, 30), 1.0)
                    }
                }
            };
            trackGrid.Children.Add(_progressFill);
            track.Child = trackGrid;
            _progressPanel.Children.Add(track);
            body.Children.Add(_progressPanel);

            cardGrid.Children.Add(body);
            cardGrid.Children.Add(sysTag);
            cardGrid.Children.Add(_closeBtn);
            card.Child = cardGrid;
            root.Children.Add(card);
            Content = root;

            Loaded += (s, e) =>
            {
                BeginAnimation(OpacityProperty, new DoubleAnimation(0, 1, TimeSpan.FromMilliseconds(220)));

                var pulse = new DoubleAnimation(0.22, 0.65, TimeSpan.FromMilliseconds(1500))
                {
                    AutoReverse = true,
                    RepeatBehavior = RepeatBehavior.Forever,
                    EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut }
                };
                aura.BeginAnimation(OpacityProperty, pulse);

                if (!_hasConfirmStep)
                {
                    StartShimmerAnimation();
                }
            };

            _msgTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(1600) };
            _msgTimer.Tick += (s, e) =>
            {
                if (_closing || !_installing) return;
                if (_msgIndex < Messages.Length - 1)
                {
                    _msgIndex++;
                    _statusText.Text = Messages[_msgIndex];
                }
            };

            _watchTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(150) };
            _watchTimer.Tick += (s, e) => CheckShouldClose();
            _watchTimer.Start();

            if (!_hasConfirmStep)
            {
                _installing = true;
                _installStartedAt = DateTime.UtcNow;
                _msgTimer.Start();
            }
        }

        private static Button BuildDarkButton(string text, bool primary, double height, double width)
        {
            var btn = new Button
            {
                Content = text,
                Height = height,
                Cursor = Cursors.Hand,
                FontFamily = new FontFamily("Consolas, Microsoft YaHei UI"),
                FontSize = primary ? 13 : 12,
                FontWeight = primary ? FontWeights.Bold : FontWeights.Normal,
                Foreground = primary
                    ? new SolidColorBrush(Color.FromRgb(9, 11, 10))
                    : new SolidColorBrush(Color.FromRgb(214, 220, 210)),
                Background = primary
                    ? new SolidColorBrush(Color.FromRgb(194, 229, 40))
                    : new SolidColorBrush(Color.FromRgb(24, 30, 27)),
                BorderBrush = primary
                    ? Brushes.Transparent
                    : new SolidColorBrush(Color.FromRgb(57, 70, 62)),
                BorderThickness = new Thickness(primary ? 0 : 1)
            };
            if (!double.IsNaN(width)) btn.Width = width;

            var template = new ControlTemplate(typeof(Button));
            var borderFactory = new FrameworkElementFactory(typeof(Border));
            borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(1));
            borderFactory.SetBinding(Border.BackgroundProperty, new System.Windows.Data.Binding("Background") { RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent) });
            borderFactory.SetBinding(Border.BorderBrushProperty, new System.Windows.Data.Binding("BorderBrush") { RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent) });
            borderFactory.SetBinding(Border.BorderThicknessProperty, new System.Windows.Data.Binding("BorderThickness") { RelativeSource = new System.Windows.Data.RelativeSource(System.Windows.Data.RelativeSourceMode.TemplatedParent) });

            var contentFactory = new FrameworkElementFactory(typeof(ContentPresenter));
            contentFactory.SetValue(HorizontalAlignmentProperty, HorizontalAlignment.Center);
            contentFactory.SetValue(VerticalAlignmentProperty, VerticalAlignment.Center);
            borderFactory.AppendChild(contentFactory);
            template.VisualTree = borderFactory;
            btn.Template = template;
            return btn;
        }

        private void BrowseFolder()
        {
            Topmost = false;
            try
            {
                using (var dlg = new Forms.FolderBrowserDialog())
                {
                    dlg.Description = T("选择 Downloader Pro 的安装文件夹", "Select installation folder for Downloader Pro");
                    dlg.ShowNewFolderButton = true;
                    string current = (_dirBox.Text ?? "").Trim();
                    if (Directory.Exists(current))
                    {
                        dlg.SelectedPath = current;
                    }
                    else
                    {
                        string parent = System.IO.Path.GetDirectoryName(current);
                        if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent))
                            dlg.SelectedPath = parent;
                    }
                    if (dlg.ShowDialog() == Forms.DialogResult.OK && !string.IsNullOrWhiteSpace(dlg.SelectedPath))
                    {
                        string chosen = dlg.SelectedPath.TrimEnd('\\');
                        if (!chosen.EndsWith("DownloaderPro", StringComparison.OrdinalIgnoreCase) &&
                            !chosen.EndsWith("Downloader Pro", StringComparison.OrdinalIgnoreCase))
                        {
                            chosen = System.IO.Path.Combine(chosen, "DownloaderPro");
                        }
                        _dirBox.Text = chosen;
                    }
                }
            }
            finally
            {
                Topmost = true;
                Activate();
            }
        }

        private void BeginInstall()
        {
            if (_installing || _closing) return;
            string chosen = (_dirBox.Text ?? "").Trim();
            if (string.IsNullOrEmpty(chosen)) return;

            try
            {
                File.WriteAllText(_confirmFile, chosen, new UTF8Encoding(false));
            }
            catch
            {
                return;
            }

            _installing = true;
            _installStartedAt = DateTime.UtcNow;
            _closeBtn.Visibility = Visibility.Collapsed;
            _setupPanel.Visibility = Visibility.Collapsed;
            _progressPanel.Visibility = Visibility.Visible;
            _statusText.Text = Messages[0];
            _msgIndex = 0;
            StartShimmerAnimation();
            _msgTimer.Start();
        }

        private void CancelAndClose()
        {
            if (_closing) return;
            _closing = true;
            try
            {
                if (!string.IsNullOrEmpty(_cancelFile))
                    File.WriteAllText(_cancelFile, "1");
            }
            catch { }
            Close();
        }

        private void StartShimmerAnimation()
        {
            var sweep = new DoubleAnimation(-160, 440, TimeSpan.FromMilliseconds(1300))
            {
                RepeatBehavior = RepeatBehavior.Forever,
                EasingFunction = new CubicEase { EasingMode = EasingMode.EaseInOut }
            };
            _shimmerTransform.BeginAnimation(TranslateTransform.XProperty, sweep);
        }

        private void CheckShouldClose()
        {
            if (_closing) return;
            bool parentGone = false;
            if (_parentPid > 0)
            {
                try
                {
                    var proc = Process.GetProcessById(_parentPid);
                    parentGone = proc.HasExited;
                }
                catch
                {
                    parentGone = true;
                }
            }

            if (!_installing)
            {
                if (parentGone)
                {
                    _closing = true;
                    _watchTimer.Stop();
                    Close();
                }
                return;
            }

            bool doneSignaled = !string.IsNullOrEmpty(_doneFile) && File.Exists(_doneFile);
            bool timedOut = (DateTime.UtcNow - _installStartedAt).TotalSeconds > 180;

            if (doneSignaled || parentGone || timedOut)
            {
                _closing = true;
                _watchTimer.Stop();
                _msgTimer.Stop();
                _statusText.Text = T("安装完成，正在启动 Downloader Pro…", "Setup complete, launching Downloader Pro…");
                _shimmerTransform.BeginAnimation(TranslateTransform.XProperty, null);
                _shimmerTransform.X = 0;
                _progressFill.Width = double.NaN;
                _progressFill.HorizontalAlignment = HorizontalAlignment.Stretch;

                var fadeTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(320) };
                fadeTimer.Tick += (s2, e2) =>
                {
                    fadeTimer.Stop();
                    var fadeOut = new DoubleAnimation(1, 0, TimeSpan.FromMilliseconds(220));
                    fadeOut.Completed += (s3, e3) => Close();
                    BeginAnimation(OpacityProperty, fadeOut);
                };
                fadeTimer.Start();
            }
        }

        private static string GetVersionBadgeText()
        {
            try
            {
                var asm = Assembly.GetExecutingAssembly();
                var attr = Attribute.GetCustomAttribute(asm, typeof(AssemblyInformationalVersionAttribute)) as AssemblyInformationalVersionAttribute;
                var ver = attr != null ? attr.InformationalVersion : null;
                if (string.IsNullOrWhiteSpace(ver))
                {
                    var v = asm.GetName().Version;
                    if (v != null && (v.Major > 0 || v.Minor > 0 || v.Build > 0))
                    {
                        ver = string.Format("{0}.{1}.{2}", v.Major, v.Minor, v.Build);
                    }
                }
                if (!string.IsNullOrWhiteSpace(ver))
                {
                    ver = ver.Trim();
                    if (!ver.StartsWith("v", StringComparison.OrdinalIgnoreCase)) ver = "v" + ver;
                    return ver + "-SYS";
                }
            }
            catch { }
            return "v1.0.0-SYS";
        }

        private static BitmapImage LoadEmbeddedIcon()
        {
            try
            {
                var asm = Assembly.GetExecutingAssembly();
                using (var stream = asm.GetManifestResourceStream("downloader-icon.png"))
                {
                    if (stream == null) return null;
                    var bmp = new BitmapImage();
                    bmp.BeginInit();
                    bmp.StreamSource = stream;
                    bmp.CacheOption = BitmapCacheOption.OnLoad;
                    bmp.EndInit();
                    bmp.Freeze();
                    return bmp;
                }
            }
            catch
            {
                return null;
            }
        }
    }
}
