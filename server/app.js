const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const Jimp = require('jimp');
const QrCode = require('qrcode-reader');
const Certificate = require('./models/Certificate');
const pdf = require('pdf-parse');

const app = express();
const port = 5000;

app.use(cors());
app.use(express.json());

// Connect to MongoDB
mongoose.connect('mongodb://127.0.0.1:27017/certificateDB')
  .then(() => console.log('Connected to MongoDB'))
  .catch(err => console.error('MongoDB connection error:', err));

// Create uploads directory if it doesn't exist
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir);
}

// Set up multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    // Ensure uploads directory exists
    if (!fs.existsSync('uploads')) {
      fs.mkdirSync('uploads');
    }
    cb(null, 'uploads');
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + '-' + file.originalname);
  }
});

const upload = multer({ storage: storage });

// Serve static files from the uploads directory
app.use('/uploads', express.static('uploads'));

// API routes
app.post('/api/upload', upload.single('certificate'), async (req, res) => {
  try {
    if (!req.file) {
      console.error('No file received in request');
      return res.status(400).json({ message: 'No file uploaded' });
    }

    // Log the incoming request
    console.log('Upload request:', {
      file: req.file.originalname,
      type: req.body.type,
      mimetype: req.file.mimetype,
      body: req.body
    });

    // Ensure the type is set correctly
    const certificateType = req.body.type || 'regular';
    console.log('Certificate type:', certificateType);

    // Create the full URL for the file
    const fileUrl = `${req.protocol}://${req.get('host')}/uploads/${req.file.filename}`;

    // Create new certificate document
    const newCertificate = new Certificate({
      filename: req.file.originalname,
      path: req.file.path,
      url: fileUrl,
      uploadedBy: 'Student',
      type: certificateType
    });

    console.log('Saving certificate:', newCertificate);

    // Save to database
    const savedCertificate = await newCertificate.save();
    console.log('Saved certificate:', savedCertificate);

    // Verify the save was successful
    const verifiedCert = await Certificate.findById(savedCertificate._id);
    if (!verifiedCert) {
      throw new Error('Certificate was not saved properly');
    }

    console.log('Verified saved certificate:', verifiedCert);

    res.status(201).json({ 
      message: 'Certificate uploaded successfully',
      certificate: savedCertificate 
    });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ 
      message: 'Error uploading certificate', 
      error: error.message,
      stack: error.stack 
    });
  }
});

app.get('/api/certificates', async (req, res) => {
  try {
    const certificates = await Certificate.find().sort({ uploadDate: -1 });
    console.log('Fetched certificates:', {
      total: certificates.length,
      byType: certificates.reduce((acc, cert) => {
        acc[cert.type] = (acc[cert.type] || 0) + 1;
        return acc;
      }, {}),
      certificates: certificates
    });
    res.json(certificates);
  } catch (error) {
    console.error('Error fetching certificates:', error);
    res.status(500).json({ 
      message: 'Error fetching certificates', 
      error: error.message 
    });
  }
});

// Update the edge detection analysis function
async function analyzeEdges(imageBuffer) {
  try {
    const { data, info } = await sharp(imageBuffer)
      .grayscale()
      .convolve({
        width: 3,
        height: 3,
        kernel: [
          -1, -1, -1,
          -1,  8, -1,
          -1, -1, -1
        ]
      })
      .raw()
      .toBuffer({ resolveWithObject: true });

    // Analyze edge intensity with adjusted thresholds
    let edgeCount = 0;
    let strongEdges = 0;
    let weakEdges = 0;
    const threshold = 25;  // Lower threshold to catch more edges
    const strongThreshold = 50; // Lower threshold for strong edges
    const weakThreshold = 15;   // Threshold for weak edges

    for (let i = 0; i < data.length; i++) {
      if (data[i] > weakThreshold) {
        weakEdges++;
      }
      if (data[i] > threshold) {
        edgeCount++;
        if (data[i] > strongThreshold) {
          strongEdges++;
        }
      }
    }

    const totalPixels = data.length;
    const edgeDensity = edgeCount / totalPixels;
    const strongEdgeDensity = strongEdges / totalPixels;
    const weakEdgeDensity = weakEdges / totalPixels;
    const edgeRatio = strongEdges / (weakEdges + 1); // Avoid division by zero

    // More comprehensive suspicious detection
    return {
      edgeDensity,
      strongEdgeDensity,
      weakEdgeDensity,
      edgeRatio,
      isSuspicious: (
        edgeDensity < 0.02 || // Too few edges
        edgeDensity > 0.5 ||  // Too many edges (noise)
        strongEdgeDensity < 0.01 || // Too few strong edges
        edgeRatio < 0.05 || // Imbalance between strong and weak edges
        weakEdgeDensity > 0.6 // Too many weak edges
      )
    };
  } catch (error) {
    console.error('Edge detection error:', error);
    throw error;
  }
}

// Update the verification endpoint's decision logic
app.post('/api/verify', upload.single('certificate'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ 
        isAuthentic: false, 
        message: 'No file provided' 
      });
    }

    // For certificates with QR code
    if (req.body.verificationMethod === 'qr') {
      try {
        console.log('Starting QR code verification...');
        console.log('File path:', req.file.path);
        
        // Read the file buffer first
        const imageBuffer = await fs.promises.readFile(req.file.path);
        console.log('Image buffer read successfully');
        
        // Read the image with Jimp
        const image = await Jimp.read(imageBuffer);
        console.log('Jimp image created successfully');
        
        // Create QR code reader
        const qrCode = new QrCode();
        
        // Create a promise to handle QR code scanning
        const value = await new Promise((resolve, reject) => {
          qrCode.callback = (err, value) => {
            if (err) {
              console.error('QR code callback error:', err);
              reject(err);
            } else {
              console.log('QR code found:', value);
              resolve(value);
            }
          };
          
          // Decode the QR code
          qrCode.decode(image.bitmap);
        });

        // Check if a valid URL was found in the QR code
        if (value && value.result) {
          console.log('Valid QR code URL found:', value.result);
          return res.json({ 
            isAuthentic: true,
            message: 'QR code verified successfully',
            url: value.result
          });
        } else {
          console.log('No valid QR code found in image');
          return res.json({ 
            isAuthentic: false,
            message: 'No valid QR code found'
          });
        }
      } catch (error) {
        console.error('QR code scanning error:', error);
        return res.status(400).json({
          isAuthentic: false,
          message: 'Error scanning QR code: ' + error.message
        });
      } finally {
        // Clean up the uploaded file
        if (req.file && req.file.path) {
          fs.unlink(req.file.path, (err) => {
            if (err) console.error('Error deleting temporary file:', err);
          });
        }
      }
    }
    // For regular certificates
    else {
      if (!req.file.mimetype.startsWith('image/')) {
        return res.status(400).json({
          isAuthentic: false,
          message: 'Please upload an image file for analysis'
        });
      }

      try {
        const imageBuffer = await fs.promises.readFile(req.file.path);
        const { data: histogramData } = await sharp(imageBuffer)
          .grayscale()
          .raw()
          .toBuffer({ resolveWithObject: true });

        const histogram = new Array(256).fill(0);
        for (let i = 0; i < histogramData.length; i++) {
          histogram[histogramData[i]]++;
        }

        const histogramAnalysis = analyzeHistogram(histogram);
        const edgeAnalysis = await analyzeEdges(imageBuffer);

        // Enhanced decision logic
        const isTampered = (
          histogramAnalysis.isTampered || // Clear histogram evidence
          (edgeAnalysis.isSuspicious && histogramAnalysis.totalScore > 0.3) || // Combined evidence
          histogramAnalysis.totalScore > 0.7 || // Strong histogram evidence
          (edgeAnalysis.edgeRatio < 0.05 && histogramAnalysis.totalScore > 0.4) // Suspicious edge patterns with supporting histogram evidence
        );

        return res.json({
          isAuthentic: !isTampered,
          message: isTampered 
            ? 'Certificate appears to be tampered with'
            : 'Certificate appears to be authentic',
          details: isTampered ? histogramAnalysis.details : [],
          analysis: {
            histogram: histogramAnalysis,
            edges: edgeAnalysis
          }
        });
      } catch (error) {
        console.error('Error analyzing certificate:', error);
        return res.status(500).json({
          isAuthentic: false,
          message: 'Error analyzing certificate: ' + error.message
        });
      }
    }
  } catch (error) {
    console.error('Verification error:', error);
    res.status(500).json({ 
      isAuthentic: false, 
      message: 'Error during verification: ' + error.message 
    });
  } finally {
    // Clean up uploaded file
    if (req.file && req.file.path) {
      fs.unlink(req.file.path, (err) => {
        if (err) console.error('Error deleting temporary file:', err);
      });
    }
  }
});

// Update the histogram analysis function
function analyzeHistogram(histogram) {
  const result = {
    isTampered: false,
    totalScore: 0,
    details: []
  };

  // Calculate basic statistics
  const total = histogram.reduce((a, b) => a + b, 0);
  const mean = histogram.reduce((a, b, i) => a + b * i, 0) / total;
  
  // Calculate standard deviation
  const stdDev = Math.sqrt(
    histogram.reduce((a, b, i) => a + b * Math.pow(i - mean, 2), 0) / total
  );

  // Initialize analysis metrics
  let consecutiveZeros = 0;
  let maxConsecutiveZeros = 0;
  let peakCount = 0;
  let significantPeaks = 0;
  let suddenTransitions = 0;
  let previousValue = histogram[0];

  // Analyze histogram patterns
  for (let i = 0; i < histogram.length; i++) {
    // Track consecutive zeros
    if (histogram[i] === 0) {
      consecutiveZeros++;
      maxConsecutiveZeros = Math.max(maxConsecutiveZeros, consecutiveZeros);
    } else {
      consecutiveZeros = 0;
    }

    // Detect peaks
    if (i > 0 && i < histogram.length - 1) {
      if (histogram[i] > histogram[i-1] && histogram[i] > histogram[i+1]) {
        peakCount++;
        // Check for very sharp peaks (potential tampering)
        if (histogram[i] > mean + 5 * stdDev && 
            histogram[i] > 2 * Math.max(histogram[i-1], histogram[i+1])) {
          significantPeaks++;
        }
      }
    }

    // Check for sudden transitions
    if (i > 0) {
      const transition = Math.abs(histogram[i] - previousValue);
      if (transition > mean * 2) {
        suddenTransitions++;
      }
    }
    previousValue = histogram[i];
  }

  // Score calculation with adjusted weights
  if (maxConsecutiveZeros > 50) {
    result.totalScore += 0.3;
    result.details.push('Suspicious gaps in color distribution');
  }

  if (significantPeaks > 5) {
    result.totalScore += 0.3;
    result.details.push('Sharp peaks detected (possible tampering)');
  }

  if (suddenTransitions > 10) {
    result.totalScore += 0.2;
    result.details.push('Abrupt color transitions detected');
  }

  const entropy = calculateEntropy(histogram, total);
  if (entropy < 2.5) {
    result.totalScore += 0.2;
    result.details.push('Low color variation (possible manipulation)');
  }

  // Final decision with adjusted threshold
  result.isTampered = result.totalScore > 0.5;

  return result;
}

function calculateHistogramSmoothness(histogram) {
  let differences = 0;
  let nonZeroCount = 0;
  const maxVal = Math.max(...histogram);
  const threshold = maxVal * 0.01; // Increased threshold

  for (let i = 1; i < histogram.length; i++) {
    if (histogram[i] > threshold || histogram[i-1] > threshold) {
      differences += Math.abs(histogram[i] - histogram[i-1]);
      nonZeroCount++;
    }
  }

  return nonZeroCount > 0 ? differences / (nonZeroCount * maxVal) : 1;
}

function calculateEntropy(histogram, total) {
  let entropy = 0;
  const smoothingFactor = 1e-10; // Add smoothing to avoid log(0)
  
  for (let i = 0; i < histogram.length; i++) {
    if (histogram[i] > 0) {
      const probability = histogram[i] / total;
      entropy -= probability * Math.log2(probability + smoothingFactor);
    }
  }
  
  return entropy;
}

app.post('/api/verify-histogram', upload.single('certificate'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ 
        isAuthentic: false, 
        reason: 'No file provided' 
      });
    }

    // Read the image using sharp
    const image = sharp(req.file.buffer);
    const metadata = await image.metadata();
    
    // Convert to grayscale and get pixel data
    const { data, info } = await image
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });

    // Calculate histogram
    const histogram = new Array(256).fill(0);
    for (let i = 0; i < data.length; i++) {
      histogram[data[i]]++;
    }

    // Analyze histogram for tampering
    const suspiciousPatterns = detectSuspiciousPatterns(histogram);
    
    // Check for potential tampering
    if (suspiciousPatterns.length > 0) {
      return res.json({
        isAuthentic: false,
        reason: `Suspicious patterns detected: ${suspiciousPatterns.join(', ')}`
      });
    }

    return res.json({
      isAuthentic: true,
      reason: 'No suspicious patterns detected'
    });

  } catch (error) {
    console.error('Error analyzing certificate:', error);
    res.status(500).json({ 
      isAuthentic: false, 
      reason: 'Error during analysis' 
    });
  }
});

function detectSuspiciousPatterns(histogram) {
  const suspiciousPatterns = [];
  
  // Calculate statistics
  const total = histogram.reduce((a, b) => a + b, 0);
  const mean = histogram.reduce((a, b, i) => a + b * i, 0) / total;
  
  // Check for unusual peaks (potential paint/edit areas)
  const stdDev = Math.sqrt(
    histogram.reduce((a, b, i) => a + b * (i - mean) ** 2, 0) / total
  );
  
  // Check for suspicious patterns
  let consecutiveZeros = 0;
  let hasLargePeak = false;
  
  for (let i = 0; i < histogram.length; i++) {
    // Check for unusual peaks
    if (histogram[i] > mean + 3 * stdDev) {
      hasLargePeak = true;
    }
    
    // Check for gaps in histogram (potential editing)
    if (histogram[i] === 0) {
      consecutiveZeros++;
    } else {
      if (consecutiveZeros > 20) { // Threshold for suspicious gaps
        suspiciousPatterns.push('Large gaps in color distribution');
      }
      consecutiveZeros = 0;
    }
  }
  
  if (hasLargePeak) {
    suspiciousPatterns.push('Unusual peaks detected (possible editing)');
  }
  
  // Check for overall distribution uniformity
  const variance = histogram.reduce((a, b) => a + Math.abs(b - mean), 0) / total;
  if (variance < 10) { // Threshold for suspicious uniformity
    suspiciousPatterns.push('Unusually uniform distribution');
  }
  
  return suspiciousPatterns;
}

// Add this function before analyzePeakSpacing
function calculateLocalVariance(histogram) {
  let totalVariance = 0;
  const windowSize = 5;

  for (let i = windowSize; i < histogram.length - windowSize; i++) {
    const window = histogram.slice(i - windowSize, i + windowSize);
    const windowMean = window.reduce((a, b) => a + b, 0) / window.length;
    const variance = window.reduce((a, b) => a + Math.pow(b - windowMean, 2), 0) / window.length;
    totalVariance += variance;
  }

  return totalVariance / (histogram.length - 2 * windowSize) / Math.pow(Math.max(...histogram), 2);
}

// Add this function back after the calculateLocalVariance function
function analyzePeakSpacing(histogram, threshold) {
  const peakPositions = [];
  
  // Find peaks
  for (let i = 1; i < histogram.length - 1; i++) {
    if (histogram[i] > threshold && 
        histogram[i] > histogram[i-1] && 
        histogram[i] > histogram[i+1]) {
      peakPositions.push(i);
    }
  }

  if (peakPositions.length < 2) return 1;

  // Calculate average spacing between peaks
  let totalSpacing = 0;
  for (let i = 1; i < peakPositions.length; i++) {
    totalSpacing += peakPositions[i] - peakPositions[i-1];
  }

  return totalSpacing / (peakPositions.length - 1) / 256;
}

app.delete('/api/certificates/:id', async (req, res) => {
  try {
    const certificate = await Certificate.findById(req.params.id);
    
    if (!certificate) {
      return res.status(404).json({ message: 'Certificate not found' });
    }

    // Delete the file from uploads folder
    if (certificate.path) {
      const filePath = path.join(__dirname, certificate.path);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }

    // Delete from database
    await Certificate.findByIdAndDelete(req.params.id);
    
    res.json({ message: 'Certificate deleted successfully' });
  } catch (error) {
    console.error('Delete error:', error);
    res.status(500).json({ message: 'Error deleting certificate', error: error.message });
  }
});

app.listen(port, () => {
  console.log(`Server running on port ${port}`);
});